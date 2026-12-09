import { and, type SQL } from "drizzle-orm";

import type {
  ScopedDeleteBuilder,
  ScopedInsertBuilder,
  ScopedMutationResult,
  ScopedTable,
  ScopedTableRule,
  ScopedUpdateBuilder,
} from "../types.js";
import type { DrizzleLikeDb, NormalizedCreateScopedDbOptions } from "./options.js";
import { combineReferenceGuards, createReferenceGuard, type ReferenceGuard } from "./references.js";
import {
  assertWhereAllowed,
  createInvalidConflictTargetError,
  createInvalidInsertError,
  createInvalidUpdateError,
  getRuleTableName,
  resolveScopePredicate,
  scopeCondition,
} from "./scope.js";

/**
 * Wrap the raw dialect insert result so the scoped facade can expose `$unsafeUnscoped()` — a local
 * escape that returns the raw builder (already carrying the scoped values) for conflict/upsert
 * chaining. Safe dialect methods are allowlisted, validated where needed, and rewrapped when they
 * keep chaining; unknown raw builder methods throw instead of reopening unguarded builder state.
 *
 * When the rule declares scoped references, `guards` holds the check that must pass before any
 * terminal method runs the statement. Drizzle's conflict methods change the insert builder in place,
 * so every wrapper of one insert shares the holder: a check added by `.onConflictDoUpdate(...)` also
 * applies when the caller executes an earlier wrapper of the same builder.
 */
function wrapScopedInsertResult<TScope, TTable extends ScopedTable, TResult extends object>(
  db: object,
  raw: TResult,
  rule: ScopedTableRule<TScope, TTable>,
  options: NormalizedCreateScopedDbOptions<TScope>,
  guards: ReferenceGuardHolder | undefined,
): TResult {
  return new Proxy(
    {},
    {
      getPrototypeOf() {
        return null;
      },
      get(_target, property) {
        if (property === "$unsafeUnscoped") {
          return () => raw;
        }
        if (isUnsafeObjectPrototypeProperty(property)) {
          return undefined;
        }

        const value = Reflect.get(raw, property, raw);
        if (property === "$dynamic" && typeof value === "function") {
          return () => {
            throw createInvalidConflictTargetError(getRuleTableName(rule), options);
          };
        }

        const guarded = guards && getGuardedTerminal(raw, property, value, guards);
        if (guarded) {
          return guarded;
        }

        if (property === "then" || property === "catch" || property === "finally") {
          return typeof value === "function" ? value.bind(raw) : value;
        }

        if (property === "$returningId" && typeof value === "function" && guards) {
          return (...args: unknown[]) =>
            wrapScopedInsertResult(db, value.apply(raw, args) as TResult, rule, options, guards);
        }

        if ((property === "$returningId" || property === "run") && typeof value === "function") {
          return value.bind(raw);
        }

        if (property === "returning" && typeof value === "function") {
          return (...args: unknown[]) =>
            wrapScopedInsertResult(db, value.apply(raw, args) as TResult, rule, options, guards);
        }

        if (property === "onConflictDoUpdate" && typeof value === "function") {
          return (config: unknown) => {
            const configRecord = assertScopedConflictUpdateAllowed(config, rule, options);
            const scopeGuard = resolveScopePredicate(rule, options);
            if (!scopeGuard) {
              throw createInvalidConflictTargetError(getRuleTableName(rule), options);
            }
            const { where: legacyWhere, ...configWithoutLegacyWhere } = configRecord;
            const callerSetWhere =
              configRecord.setWhere && legacyWhere
                ? and(legacyWhere as SQL, configRecord.setWhere as SQL)
                : ((configRecord.setWhere ?? legacyWhere) as SQL | undefined);
            const setWhere = callerSetWhere ? and(callerSetWhere, scopeGuard) : scopeGuard;
            const guardedConfig = { ...configWithoutLegacyWhere, setWhere };
            // The conflict update can repoint references too, so its payload is checked as well.
            const setGuard = createReferenceGuard(
              db,
              rule,
              [configRecord.set as Record<string, unknown>],
              options,
            );
            if (guards) {
              guards.current = combineReferenceGuards(guards.current, setGuard);
            }
            return wrapScopedInsertResult(
              db,
              value.call(raw, guardedConfig),
              rule,
              options,
              guards,
            );
          };
        }

        if (property === "onConflictDoNothing" && typeof value === "function") {
          return (...args: unknown[]) =>
            wrapScopedInsertResult(db, value.apply(raw, args), rule, options, guards);
        }

        if (property === "onDuplicateKeyUpdate" && typeof value === "function") {
          return () => {
            throw createInvalidConflictTargetError(getRuleTableName(rule), options);
          };
        }

        if (typeof value === "function") {
          return () => {
            throw createInvalidConflictTargetError(getRuleTableName(rule), options);
          };
        }

        return value;
      },
    },
  ) as TResult;
}

/** The reference check a mutation must pass before it executes, shared by every wrapper of it. */
type ReferenceGuardHolder = { current: ReferenceGuard | undefined };

/**
 * For a mutation on a table with scoped references, return a replacement for a terminal method that
 * runs the current reference guard first, or `undefined` when `property` is not a terminal method.
 * The guard is read when the method runs, not when it is looked up.
 */
function getGuardedTerminal(
  raw: object,
  property: string | symbol,
  value: unknown,
  guards: ReferenceGuardHolder,
): unknown {
  if (typeof value !== "function") {
    return undefined;
  }

  if (property === "run") {
    // `.run()` is synchronous on synchronous SQLite drivers, so the guard must not force a promise.
    return (...args: unknown[]) => {
      const pending = guards.current?.run();
      return pending ? pending.then(() => value.apply(raw, args)) : value.apply(raw, args);
    };
  }

  if (property !== "then" && property !== "catch" && property !== "finally") {
    return undefined;
  }

  // Resolving with the raw builder executes it, after the guard has passed.
  const execute = () =>
    Promise.resolve()
      .then(() => guards.current?.run())
      .then(() => raw as PromiseLike<unknown>);
  if (property === "then") {
    return (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      execute().then(onFulfilled, onRejected);
  }
  if (property === "catch") {
    return (onRejected?: (reason: unknown) => unknown) => execute().catch(onRejected);
  }
  return (onFinally?: () => void) => execute().finally(onFinally);
}

function isUnsafeObjectPrototypeProperty(property: string | symbol): boolean {
  return (
    property === "__proto__" ||
    property === "constructor" ||
    property === "valueOf" ||
    property === "__defineGetter__" ||
    property === "__defineSetter__" ||
    property === "__lookupGetter__" ||
    property === "__lookupSetter__"
  );
}

function assertScopedConflictUpdateAllowed<TScope, TTable extends ScopedTable>(
  config: unknown,
  rule: ScopedTableRule<TScope, TTable>,
  options: NormalizedCreateScopedDbOptions<TScope>,
): Record<string, unknown> & { set?: unknown; setWhere?: unknown } {
  const tableName = getRuleTableName(rule);
  const configRecord = config as (Record<string, unknown> & { set?: unknown }) | null;
  if (!configRecord || typeof configRecord !== "object") {
    throw createInvalidConflictTargetError(tableName, options);
  }

  if (!rule.validateInsert || !rule.validateUpdate) {
    throw createInvalidConflictTargetError(tableName, options);
  }

  const set = configRecord.set;
  const setRecord = set as Record<string, unknown>;
  if (!set || typeof set !== "object" || !rule.validateUpdate(setRecord, options.scopeValue)) {
    throw createInvalidUpdateError(tableName, (set ?? {}) as Record<string, unknown>, options);
  }

  return configRecord;
}

/** Create an insert builder that validates scoped values. */
export function createScopedInsertBuilder<TScope, TTable extends ScopedTable>(
  db: object,
  table: TTable,
  rule: ScopedTableRule<TScope, TTable>,
  options: NormalizedCreateScopedDbOptions<TScope>,
): ScopedInsertBuilder {
  const dbRecord = db as DrizzleLikeDb;
  const insertBuilder = dbRecord.insert(table);

  return {
    values(valuesOrArray: Record<string, unknown> | Record<string, unknown>[]) {
      const valuesArray = Array.isArray(valuesOrArray) ? valuesOrArray : [valuesOrArray];

      if (rule.validateInsert) {
        for (const row of valuesArray) {
          if (!rule.validateInsert(row, options.scopeValue)) {
            throw createInvalidInsertError(getRuleTableName(rule), row, options);
          }
        }
      }

      const guards = rule.references && {
        current: createReferenceGuard(db, rule, valuesArray, options),
      };
      return wrapScopedInsertResult(db, insertBuilder.values(valuesOrArray), rule, options, guards);
    },
  };
}

/** Create an update builder that injects scoped predicates into where clauses. */
export function createScopedUpdateBuilder<TScope, TTable extends ScopedTable>(
  db: object,
  table: TTable,
  rule: ScopedTableRule<TScope, TTable>,
  options: NormalizedCreateScopedDbOptions<TScope>,
): ScopedUpdateBuilder {
  const dbRecord = db as DrizzleLikeDb;
  const updateBuilder = dbRecord.update(table);

  return {
    set(values: Record<string, unknown>) {
      if (rule.validateUpdate) {
        if (!rule.validateUpdate(values, options.scopeValue)) {
          throw createInvalidUpdateError(getRuleTableName(rule), values, options);
        }
      }
      const guard = createReferenceGuard(db, rule, [values], options);
      const guards = guard && { current: guard };
      const setBuilder = updateBuilder.set(values);

      return {
        where(condition: SQL | undefined) {
          assertWhereAllowed(condition, rule, options);
          const rawResult = setBuilder.where(scopeCondition(condition, rule, options));
          return createScopedMutationResult(rawResult, guards);
        },
      };
    },
  };
}

/** Create a delete builder that injects scoped predicates into where clauses. */
export function createScopedDeleteBuilder<TScope, TTable extends ScopedTable>(
  db: object,
  table: TTable,
  rule: ScopedTableRule<TScope, TTable>,
  options: NormalizedCreateScopedDbOptions<TScope>,
): ScopedDeleteBuilder {
  const dbRecord = db as DrizzleLikeDb;
  const deleteBuilder = dbRecord.delete(table);

  return {
    where(condition: SQL | undefined) {
      assertWhereAllowed(condition, rule, options);
      const rawResult = deleteBuilder.where(scopeCondition(condition, rule, options));
      return createScopedMutationResult(rawResult);
    },
  };
}

/**
 * Wrap a mutation result with the scoped facade type while preserving dialect terminal methods.
 * `guards`, when present, verifies the mutation's scoped references before a terminal method runs it.
 */
function createScopedMutationResult<TRaw>(
  rawResult: TRaw,
  guards?: ReferenceGuardHolder,
): ScopedMutationResult<TRaw> {
  if (!rawResult || typeof rawResult !== "object") {
    return rawResult as ScopedMutationResult<TRaw>;
  }

  return new Proxy(
    {},
    {
      getPrototypeOf() {
        return null;
      },
      get(_target, property) {
        if (property === "where" || property === "$dynamic") {
          return () => {
            throw new Error("Scoped mutation results do not expose raw query-builder chaining.");
          };
        }
        if (isUnsafeObjectPrototypeProperty(property)) {
          return undefined;
        }

        const value = Reflect.get(rawResult as object, property, rawResult);
        const guarded = guards && getGuardedTerminal(rawResult as object, property, value, guards);
        if (guarded) {
          return guarded;
        }

        if (property === "then" || property === "catch" || property === "finally") {
          return typeof value === "function" ? value.bind(rawResult) : value;
        }

        if (property === "returning" && typeof value === "function") {
          return (...args: unknown[]) =>
            createScopedMutationResult(value.apply(rawResult, args), guards);
        }

        if (property === "run" && typeof value === "function") {
          return value.bind(rawResult);
        }

        if (typeof value === "function") {
          return () => {
            throw new Error("Scoped mutation results do not expose raw query-builder chaining.");
          };
        }

        return value;
      },
    },
  ) as ScopedMutationResult<TRaw>;
}
