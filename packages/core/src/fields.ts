import { getTableColumns, type InferSelectModel, type Table } from "drizzle-orm";

export type DatabaseRow<T extends Table> = InferSelectModel<T, { dbColumnNames: true }>;

// The control API and provisioning tools expose D1 column names in their JSON responses.
export function databaseFields<T extends Table>(table: T) {
  const fields = Object.values(getTableColumns(table)).map((column) => [column.name, column]);
  // SAFETY: Each column is keyed by its own database name, as in the mapped type below.
  return Object.fromEntries(fields) as {
    [Column in T["_"]["columns"][keyof T["_"]["columns"]] as Column["_"]["name"]]: Column;
  };
}
