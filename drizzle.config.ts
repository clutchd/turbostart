import { defineConfig } from "drizzle-kit";

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
const databaseId = process.env.TURBOSTART_D1_DATABASE_ID?.trim() ?? "";
const token = process.env.CLOUDFLARE_API_TOKEN?.trim() ?? "";

export default defineConfig({
  dialect: "sqlite",
  driver: "d1-http",
  schema: "./packages/core/src/schema.ts",
  out: "./migrations",
  dbCredentials: {
    accountId,
    databaseId,
    token,
  },
});
