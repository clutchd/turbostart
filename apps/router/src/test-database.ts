import { Database, type SQLQueryBindings } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type * as cf from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/d1";
import * as Predicate from "effect/Predicate";

function d1Result<T>(results: T[], changes: number): cf.D1Result<T> {
  return {
    success: true,
    results,
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: results.length,
      rows_written: changes,
      last_row_id: 0,
      changed_db: changes > 0,
      changes,
    },
  };
}

const databaseTemplates = new Map<"control" | "assistant", Uint8Array>();

function databaseTemplate(schema: "control" | "assistant"): Uint8Array {
  const cached = databaseTemplates.get(schema);
  if (cached) return cached;
  const seed = new Database(":memory:");
  const dir = resolve(
    import.meta.dir,
    schema === "control" ? "../../../migrations" : "../assistant-migrations",
  );
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    seed.exec(readFileSync(resolve(dir, file), "utf8"));
  }
  const serialized = seed.serialize();
  seed.close();
  databaseTemplates.set(schema, serialized);
  return serialized;
}

export interface TestDatabaseOptions {
  readonly onQuery?: (sql: string) => void;
}

export function testDatabase(
  schema: "control" | "assistant" = "control",
  options?: TestDatabaseOptions,
) {
  const sqlite = Database.deserialize(databaseTemplate(schema));
  const dbStub: Pick<cf.D1Database, "prepare" | "batch"> = {
    async batch<T>(statements: cf.D1PreparedStatement[]): Promise<cf.D1Result<T>[]> {
      const pending = sqlite.transaction(() => statements.map((item) => item.run<T>()))();
      return Promise.all(pending);
    },
    prepare(sql: string) {
      const bind = (...args: SQLQueryBindings[]): cf.D1PreparedStatement => {
        const statement = {
          raw: async () => {
            options?.onQuery?.(sql);
            return sqlite.query(sql).values(...args);
          },
          all: async <T>() => {
            options?.onQuery?.(sql);
            return d1Result(sqlite.query<T, SQLQueryBindings[]>(sql).all(...args), 0);
          },
          run: <T>() => {
            options?.onQuery?.(sql);
            const { changes } = sqlite.query(sql).run(...args);
            return Promise.resolve(d1Result<T>([], changes));
          },
          bind,
        };
        // SAFETY: testDatabase implements the bind/raw/all/run subset of D1PreparedStatement exercised by router tests.
        return statement as cf.D1PreparedStatement;
      };
      return bind();
    },
  };
  // SAFETY: testDatabase implements the prepare/batch subset of D1Database exercised by router tests.
  const binding = dbStub as cf.D1Database;
  return { sqlite, binding, db: drizzle(binding) };
}

export interface TestKvOptions {
  readonly store?: Map<string, string>;
  readonly onDelete?: (key: string) => void;
}

export function testKv(options?: TestKvOptions) {
  const store = options?.store ?? new Map<string, string>();
  function get(key: string): Promise<string | null>;
  function get(
    key: string,
    type: "text" | { type: "text"; cacheTtl?: number },
  ): Promise<string | null>;
  function get<ExpectedValue>(
    key: string,
    type: "json" | { type: "json"; cacheTtl?: number },
  ): Promise<ExpectedValue | null>;
  function get(
    keys: string[],
    type?: "text" | { type?: "text"; cacheTtl?: number },
  ): Promise<Map<string, string | null>>;
  function get<ExpectedValue>(
    keys: string[],
    type: "json" | { type: "json"; cacheTtl?: number },
  ): Promise<Map<string, ExpectedValue | null>>;
  async function get<ExpectedValue>(
    keyOrKeys: string | string[],
    type?: "text" | "json" | { type?: "text" | "json"; cacheTtl?: number },
  ): Promise<string | ExpectedValue | null | Map<string, string | ExpectedValue | null>> {
    const resolved = Predicate.isObject(type) ? type.type : type;
    if (Array.isArray(keyOrKeys)) {
      const out = new Map<string, string | ExpectedValue | null>();
      for (const k of keyOrKeys) {
        const value = store.get(k) ?? null;
        if (value === null) {
          out.set(k, null);
        } else if (resolved === "json") {
          // SAFETY: callers supply the ExpectedValue type matching the JSON serialized into the test KV store.
          out.set(k, JSON.parse(value) as ExpectedValue);
        } else {
          out.set(k, value);
        }
      }
      return out;
    }
    const value = store.get(keyOrKeys) ?? null;
    if (value === null) return null;
    if (resolved === "json") {
      // SAFETY: callers supply the ExpectedValue type matching the JSON serialized into the test KV store.
      return JSON.parse(value) as ExpectedValue;
    }
    return value;
  }
  const kvStub = {
    get,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      options?.onDelete?.(key);
      store.delete(key);
    },
  };
  // SAFETY: testKv implements the get/put/delete subset of KVNamespace exercised by router tests.
  const kv = kvStub as cf.KVNamespace;
  return { store, kv };
}

export function mockFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  original: typeof fetch = globalThis.fetch,
): typeof fetch {
  return Object.assign(handler, { preconnect: original.preconnect });
}
