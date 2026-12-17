import { expect, test } from "bun:test";
import * as control from "@turbostart/core/schema";
import { getTableConfig, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import * as assistant from "./assistant/schema.ts";
import { operationError } from "./database.ts";
import { testDatabase } from "./test-database.ts";

for (const schema of ["control", "assistant"] as const) {
  test(`Drizzle matches the ${schema} migrations`, () => {
    const { sqlite } = testDatabase(schema);
    const dialect = new SQLiteSyncDialect();
    const tables = Object.values(schema === "control" ? control : assistant).map(getTableConfig);
    const names = sqlite.query(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    expect(names.values().flat()).toEqual(tables.map((t) => t.name).sort());
    const columns = sqlite.query("SELECT name || ':' || lower(type) FROM pragma_table_info(?)");
    const indexes = sqlite.query("SELECT name FROM pragma_index_list(?) WHERE origin='c'");
    for (const table of tables) {
      expect(columns.values(table.name).flat().sort()).toEqual(
        table.columns.map((c) => `${c.name}:${c.getSQLType()}`).sort(),
      );
      expect(indexes.values(table.name).flat().sort()).toEqual(
        table.indexes.map((i) => i.config.name).sort(),
      );
      // SQLite rejects placeholders in CHECK constraints and partial indexes.
      for (const expression of [
        ...table.checks.map((c) => c.value),
        ...table.indexes.map((i) => i.config.where),
      ]) {
        if (expression) expect(dialect.sqlToQuery(expression).params).toEqual([]);
      }
    }
    sqlite.close();
  });
}

test("database errors never expose query parameters to users", async () => {
  const { db, sqlite } = testDatabase();
  const account = {
    id: "test",
    email: "private@example.invalid",
    createdAt: "now",
    updatedAt: "now",
  };
  await db.insert(control.accounts).values(account);
  const message = await db.insert(control.accounts).values(account).catch(operationError);
  expect(message).toBe("Database unavailable. Please try again.");
  sqlite.close();
});
