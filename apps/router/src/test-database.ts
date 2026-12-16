import { Database, type SQLQueryBindings } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type * as cf from "@cloudflare/workers-types";

export function testDatabase() {
  const sqlite = new Database(":memory:");
  const dir = resolve(import.meta.dir, "../../../migrations");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(resolve(dir, file), "utf8"));
  }
  const db = {
    batch: async (items: { run: () => unknown }[]) =>
      sqlite.transaction(() => items.map((i) => i.run()))(),
    prepare(sql: string) {
      const query = sqlite.query(sql);
      const bind = (...args: SQLQueryBindings[]) => ({
        first: async () => query.get(...args),
        all: async () => ({ results: query.all(...args) }),
        run: () => ({ meta: { changes: query.run(...args).changes } }),
      });
      return { ...bind(), bind };
    },
  } as unknown as cf.D1Database;
  return { sqlite, db };
}
