import { DrizzleQueryError, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

export type Database = DrizzleD1Database;

// D1 batches commit atomically. Drizzle requires a nonempty tuple.
export async function runBatch(db: Database, statements: BatchItem<"sqlite">[]) {
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

export function excluded(column: SQLiteColumn) {
  return sql`excluded.${sql.identifier(column.name)}`;
}

// Drizzle includes all bound parameters in its error message.
export function operationError<E>(error: E, fallback?: string) {
  if (error instanceof DrizzleQueryError) return "Database unavailable. Please try again.";
  return error instanceof Error ? error.message : (fallback ?? String(error));
}
