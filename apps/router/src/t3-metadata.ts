import { eq, sql } from "drizzle-orm";
import { integer, QueryBuilder, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Read-only columns owned by T3. Keep these out of both Turbostart migration sets.
export const tasks = sqliteTable("scheduled_tasks", {
  enabled: integer("enabled"),
  nextRunAt: text("next_run_at"),
});

const pairingLinks = sqliteTable("auth_pairing_links", {
  id: text("id"),
  label: text("label"),
  consumedAt: text("consumed_at"),
});

// The inspection script runs on a customer machine without our dependencies.
export const pairingLookup = new QueryBuilder()
  .select({ id: pairingLinks.id, consumed_at: pairingLinks.consumedAt })
  .from(pairingLinks)
  .where(eq(pairingLinks.label, sql.placeholder("label")))
  .limit(sql.placeholder("limit"))
  .toSQL().sql;
