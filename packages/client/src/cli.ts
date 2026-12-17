#!/usr/bin/env bun
import * as S from "effect/Schema";
import { ClientError, createClient, operations } from "./index.ts";

const JsonFromString = S.fromJsonString(S.Json);

function json(value: string): S.Json {
  try {
    return S.decodeUnknownSync(JsonFromString)(value);
  } catch {
    throw new ClientError("Expected valid JSON. Run turboctl --help to see command schemas.");
  }
}

async function parseInput(name: string, parts: string[]) {
  if (parts.length === 1) {
    if (parts[0] === "-") return json(await Bun.stdin.text());
    if (parts[0]?.trimStart().startsWith("{")) return json(parts[0]);
  }

  const input: Record<string, S.Json> = Object.create(null);
  for (let i = 0; i < parts.length; i++) {
    const flag = parts[i]!;
    if (!/^--[a-z]+(?:-[a-z]+)*$/.test(flag))
      throw new ClientError("Use named flags or a single JSON object.");
    const key = flag.slice(2).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    if (Object.hasOwn(input, key)) throw new ClientError("Each flag may only be used once.");
    if (key === "confirm" || key === "sendInvite") {
      input[key] = true;
      continue;
    }
    const value = parts[++i];
    if (!value || value.startsWith("--"))
      throw new ClientError("Unknown flag or missing value. Check --help for supported options.");
    input[key] = key === "servers" ? json(value) : value;
  }
  if (name === "create_servers" && "handle" in input) {
    if ("servers" in input) throw new ClientError("Choose either --handle or --servers.");
    const { handle, displayName, assigneeEmail, ...rest } = input;
    const server: Record<string, S.Json> = {};
    if (handle !== undefined) server.handle = handle;
    if (displayName) server.displayName = displayName;
    if (assigneeEmail) server.assigneeEmail = assigneeEmail;
    return {
      ...rest,
      servers: [server],
    };
  }
  return input;
}

export async function main(argv: string[]) {
  const stage = argv.some((arg) => arg === "--canary" || arg === "--staging") ? "canary" : "prod";
  const readOnly = argv.includes("--read-only");
  const help = argv.includes("--help") || argv.includes("-h");
  const [command, ...parts] = argv.filter(
    (arg) => !["--help", "-h", "--canary", "--staging", "--read-only"].includes(arg),
  );
  const name = command?.replaceAll("-", "_");
  if (!name) {
    return {
      usage: "turboctl [--canary] [--read-only] <command> [--help | --flag value | JSON | -]",
      authentication:
        "Use TURBOSTART_TOKEN from the workspace dashboard. Canary also accepts a Cloudflare Access session via TURBOSTART_CF_ACCESS_TOKEN.",
      input: "Pass - to read a JSON object from stdin.",
      commands: operations
        .filter((op) => !readOnly || op.readOnly)
        .map(({ name, description, scopes }) => ({
          name: name.replaceAll("_", "-"),
          description,
          scopes,
        })),
    };
  }
  const operation = operations.find((op) => op.name === name);
  if (!operation) throw new ClientError("Unknown command. Use --help for available commands.");
  if (help) return operation;
  const input = await parseInput(name, parts);
  return createClient({ stage, readOnly }).run(name, input);
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))));
  } catch (error) {
    const message =
      error instanceof ClientError
        ? error.message
        : "Command failed. Check your dashboard before retrying.";
    console.error(JSON.stringify({ error: message }));
    process.exitCode = 1;
  }
}
