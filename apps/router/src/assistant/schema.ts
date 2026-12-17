import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const assistants = sqliteTable("assistants", {
  account: text("account").primaryKey(),
  revision: text("revision").notNull(),
  settings: text("settings").notNull(),
  report: text("report"),
  checkedDay: text("checked_day"),
});

export const assistantLimits = sqliteTable("assistant_limits", {
  account: text("account").primaryKey(),
  day: text("day").notNull(),
  requests: integer("requests").notNull(),
});
