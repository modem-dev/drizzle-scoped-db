import { and, inArray } from "drizzle-orm";

import { getColumnTable } from "../drizzle-compat.js";
import type { ScopedReference, ScopedTableRule } from "../types.js";
import {
  getRuleForTable,
  type DrizzleLikeDb,
  type NormalizedCreateScopedDbOptions,
} from "./options.js";
import { createInvalidReferenceError, getRuleTableName, requireScopePredicate } from "./scope.js";

/**
 * A pending scoped-reference check for one mutation. `run()` verifies every referenced row before
 * the write executes: it returns nothing when the driver answered synchronously, or a promise when
 * it did not, and throws (or rejects) when a referenced row is outside the scope.
 */
export type ReferenceGuard = {
  run(): PromiseLike<void> | undefined;
};

type ReferenceCheck = {
  reference: ScopedReference;
  values: unknown[];
};

/**
 * Build the reference guard for a mutation payload, or `undefined` when the rule declares no
 * references or the payload sets none of them. Values are validated eagerly, so a reference the
 * wrapper cannot verify throws when the payload is supplied rather than when the query runs.
 */
export function createReferenceGuard<TScope>(
  db: object,
  rule: ScopedTableRule<TScope>,
  rows: readonly Record<string, unknown>[],
  options: NormalizedCreateScopedDbOptions<TScope>,
): ReferenceGuard | undefined {
  if (!rule.references) {
    return undefined;
  }

  const checks: ReferenceCheck[] = [];
  for (const reference of rule.references) {
    const values = new Map<string, unknown>();
    for (const row of rows) {
      const value = row[reference.key];
      if (value === undefined || value === null) {
        continue;
      }
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
        // SQL expressions, placeholders, and other non-literal values cannot be checked up front.
        throw createInvalidReferenceError(getRuleTableName(rule), reference.columnName, options);
      }
      values.set(String(value), value);
    }
    if (values.size > 0) {
      checks.push({ reference, values: [...values.values()] });
    }
  }

  if (checks.length === 0) {
    return undefined;
  }

  return { run: () => runChecks(db as DrizzleLikeDb, rule, checks, options) };
}

/** Run two guards in order. Either may be absent. */
export function combineReferenceGuards(
  first: ReferenceGuard | undefined,
  second: ReferenceGuard | undefined,
): ReferenceGuard | undefined {
  if (!first || !second) {
    return first ?? second;
  }
  return {
    run() {
      const pending = first.run();
      return pending ? pending.then(() => second.run()) : second.run();
    },
  };
}

function runChecks<TScope>(
  db: DrizzleLikeDb,
  rule: ScopedTableRule<TScope>,
  checks: readonly ReferenceCheck[],
  options: NormalizedCreateScopedDbOptions<TScope>,
): PromiseLike<void> | undefined {
  return forEachInOrder(checks, (check) =>
    andThen(selectScopedTargets(db, check.reference, check.values, options), (found) => {
      const foundValues = new Set(found.map((row) => String(row.value)));
      const unmatched = check.values.filter((value) => !foundValues.has(String(value)));
      // A database can hand a value back in another form than it was written in: Postgres lowers
      // the case of a uuid, for one. Text comparison cannot tell such a value from a missing one,
      // so each leftover value is looked up on its own and the database's equality decides.
      return forEachInOrder(unmatched, (value) =>
        andThen(selectScopedTargets(db, check.reference, [value], options), (rows) => {
          if (rows.length === 0) {
            throw createInvalidReferenceError(
              getRuleTableName(rule),
              check.reference.columnName,
              options,
            );
          }
          return undefined;
        }),
      );
    }),
  );
}

/** Select the given values that exist inside the current scope of the reference's target table. */
function selectScopedTargets<TScope>(
  db: DrizzleLikeDb,
  reference: ScopedReference,
  values: readonly unknown[],
  options: NormalizedCreateScopedDbOptions<TScope>,
): TargetRows | PromiseLike<TargetRows> {
  const target = reference.target;
  // normalizeOptions already verified that every reference target has a rule.
  const targetTable = getColumnTable(target);
  const targetRule = getRuleForTable(targetTable, options) as ScopedTableRule<TScope>;
  const query = db
    .select({ value: target })
    .from(targetTable)
    .where(and(inArray(target, [...values]), requireScopePredicate(targetRule, options)));

  // Synchronous SQLite drivers answer through `.all()`; awaiting the builder would defer the check
  // past a synchronous `.run()`.
  return typeof query.all === "function" ? query.all() : query;
}

type TargetRows = readonly { value: unknown }[];

/** Run `step` for each item in order, staying synchronous for as long as the driver does. */
function forEachInOrder<T>(
  items: readonly T[],
  step: (item: T) => PromiseLike<void> | undefined,
  start = 0,
): PromiseLike<void> | undefined {
  for (let index = start; index < items.length; index++) {
    const pending = step(items[index] as T);
    if (pending) {
      return pending.then(() => forEachInOrder(items, step, index + 1));
    }
  }
  return undefined;
}

/** Continue with `next` once `value` is available, without forcing a synchronous value into a promise. */
function andThen<T>(
  value: T | PromiseLike<T>,
  next: (value: T) => PromiseLike<void> | undefined,
): PromiseLike<void> | undefined {
  return isThenable(value) ? value.then(next) : next(value);
}

function isThenable<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}
