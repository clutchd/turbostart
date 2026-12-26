import type { Ai, D1Database, Fetcher, ScheduledController } from "@cloudflare/workers-types";
import {
  readAssistant,
  review,
  plannerPrompt,
  readProposal,
  shoppingPrompt,
  modelText,
  suggestions,
  type Report,
} from "@turbostart/core";
import { and, asc, eq, gt, lt, ne, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { drizzle } from "drizzle-orm/d1";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { excluded } from "../database.ts";
import { isPostHogIngestPath, proxyPostHog, type FetchUpstream } from "../posthog-proxy.ts";
import { assistantLimits, assistants } from "./schema.ts";

interface Env {
  ASSETS: Fetcher;
  AI: Ai;
  CHECKS: D1Database;
  ACCESS_ISSUER: string;
  ACCESS_AUD: string;
  ASSISTANT_ORIGIN: string;
  GOOGLE_CLIENT_ID?: string;
}
const PromptPayload = Schema.Struct({ note: Schema.String });
const GraniteModelPayload = Schema.Struct({ model: Schema.Literal("granite") });
const RevisionValue = Schema.NullOr(Schema.String);

const reply = <Body>(body: Body, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
  });
let keySet: ReturnType<typeof createRemoteJWKSet> | undefined;
async function identity(request: Request, env: Env) {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (
    !token ||
    !env.ACCESS_AUD ||
    !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.ACCESS_ISSUER)
  )
    return;
  keySet ??= createRemoteJWKSet(new URL("/cdn-cgi/access/certs", env.ACCESS_ISSUER));
  const verified = await jwtVerify(token, keySet, {
    issuer: env.ACCESS_ISSUER,
    audience: env.ACCESS_AUD,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "sub"],
  }).catch(() => undefined);
  return verified?.payload.sub;
}

const DAILY_CHECK_PAGE_SIZE = 32;

export async function dailyChecks(binding: D1Database, now: number) {
  const db = drizzle(binding);
  let lastAccount: string | undefined;
  for (;;) {
    const rows = await db
      .select({
        account: assistants.account,
        revision: assistants.revision,
        settings: assistants.settings,
        report: assistants.report,
      })
      .from(assistants)
      .where(lastAccount !== undefined ? gt(assistants.account, lastAccount) : undefined)
      .orderBy(asc(assistants.account))
      .limit(DAILY_CHECK_PAGE_SIZE)
      .all();
    if (rows.length === 0) break;
    lastAccount = rows[rows.length - 1]!.account;

    const updates: BatchItem<"sqlite">[] = [];
    for (const row of rows) {
      const state = readAssistant(JSON.parse(row.settings));
      if (!state?.daily) continue;
      const previous: Report | null = row.report ? JSON.parse(row.report) : null;
      const report = review(state, now, previous);
      if (report && report !== previous) {
        updates.push(
          db
            .update(assistants)
            .set({ report: JSON.stringify(report), checkedDay: report.date })
            .where(
              and(
                eq(assistants.account, row.account),
                eq(assistants.revision, row.revision),
                sql`${assistants.checkedDay} is not ${report.date}`,
              ),
            ),
        );
      }
    }
    const [first, ...rest] = updates;
    if (first) await db.batch([first, ...rest]);
    if (rows.length < DAILY_CHECK_PAGE_SIZE) break;
  }
}

export async function assistantApi(request: Request, env: Env, account: string) {
  const url = new URL(request.url);
  const db = drizzle(env.CHECKS);
  const conflict = () =>
    reply({ error: "Your list changed on another device. Reload to see the latest version." }, 409);
  if (url.pathname === "/assistant-api/state" && request.method === "GET") {
    const row = await db
      .select({
        settings: assistants.settings,
        revision: assistants.revision,
        report: assistants.report,
      })
      .from(assistants)
      .where(eq(assistants.account, account))
      .limit(1)
      .get();
    return reply({
      kind: "canary",
      googleClient: env.GOOGLE_CLIENT_ID || undefined,
      ai: true,
      revision: row?.revision ?? null,
      state: row ? readAssistant(JSON.parse(row.settings)) : null,
      report: row?.report ? JSON.parse(row.report) : null,
    });
  }
  if (
    request.headers.get("origin") !== env.ASSISTANT_ORIGIN ||
    request.headers.get("content-type") !== "application/json"
  )
    return reply({ error: "Open the assistant in Canary to make changes." }, 403);
  const reader = request.body?.getReader();
  if (!reader) return reply({ error: "Missing request." }, 400);
  // A request can be streamed without a Content-Length header.
  let size = 0;
  let raw = "";
  const decoder = new TextDecoder();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > 240000) {
      await reader.cancel();
      return reply({ error: "Check the size of this request." }, 413);
    }
    raw += decoder.decode(chunk.value, { stream: true });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw + decoder.decode());
  } catch {
    return reply({ error: "Invalid request." }, 400);
  }
  if (!Predicate.isObjectOrArray(body)) return reply({ error: "Invalid request." }, 400);
  const plan = url.pathname === "/assistant-api/plan";
  if ((plan || url.pathname === "/assistant-api/suggest") && request.method === "POST") {
    const prompt = Schema.decodeUnknownOption(PromptPayload)(body);
    if (Option.isNone(prompt) || !prompt.value.note.trim() || prompt.value.note.length > 1200)
      return reply({ error: "Try a shorter note." }, 400);
    const day = new Date().toISOString().slice(0, 10);
    const quota = await db
      .insert(assistantLimits)
      .values({ account, day, requests: 1 })
      .onConflictDoUpdate({
        target: assistantLimits.account,
        set: {
          requests: sql`CASE WHEN ${assistantLimits.day} = ${excluded(assistantLimits.day)} THEN ${assistantLimits.requests} + 1 ELSE 1 END`,
          day: excluded(assistantLimits.day),
        },
        setWhere: or(
          ne(assistantLimits.day, excluded(assistantLimits.day)),
          lt(assistantLimits.requests, 30),
        ),
      })
      .returning({ requests: assistantLimits.requests })
      .get();
    if (!quota)
      return reply(
        { error: "Today's AI limit is reached. Add items directly or try again tomorrow." },
        429,
      );
    const model = Schema.is(GraniteModelPayload)(body)
      ? "@cf/ibm-granite/granite-4.0-h-micro"
      : "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    const answer = await env.AI.run(model, {
      messages: [
        { role: "system", content: plan ? plannerPrompt : shoppingPrompt },
        { role: "user", content: prompt.value.note },
      ],
      max_tokens: 300,
      temperature: 0,
    });
    const text = modelText(answer);
    return plan ? reply({ proposal: readProposal(text) }) : reply({ items: suggestions(text) });
  }
  if (url.pathname !== "/assistant-api/state" || !("revision" in body))
    return reply({ error: "Unknown request." }, 404);
  const previousOption = Schema.decodeUnknownOption(RevisionValue)(body.revision);
  if (Option.isNone(previousOption)) return conflict();
  const previous = previousOption.value;
  if (request.method === "DELETE") {
    if (previous === null) return conflict();
    const deleted = await db
      .delete(assistants)
      .where(and(eq(assistants.account, account), eq(assistants.revision, previous)))
      .run();
    return deleted.meta.changes ? reply({ revision: null }) : conflict();
  }
  const state = "state" in body && readAssistant(body.state);
  if (request.method !== "PUT" || !state || !state.daily)
    return reply({ error: "Choose a time for your daily check." }, 400);
  const revision = crypto.randomUUID();
  const settings = JSON.stringify(state);
  const result =
    previous === null
      ? await db
          .insert(assistants)
          .values({ account, settings, revision })
          .onConflictDoNothing()
          .run()
      : await db
          .update(assistants)
          .set({ settings, revision })
          .where(and(eq(assistants.account, account), eq(assistants.revision, previous)))
          .run();
  return result.meta.changes ? reply({ revision }) : conflict();
}

export async function handleAssistantRequest(
  request: Request,
  env: Env,
  upstream: FetchUpstream = fetch,
) {
  const url = new URL(request.url);
  if (isPostHogIngestPath(url.pathname)) return proxyPostHog(request, url, upstream);
  if (!url.pathname.startsWith("/assistant-api/"))
    return env.ASSETS.fetch(request.url, {
      method: request.method,
      headers: Object.fromEntries(request.headers),
    });
  if (url.origin !== env.ASSISTANT_ORIGIN) return reply({ error: "Use Canary." }, 403);
  const account = await identity(request, env);
  if (!account) return reply({ error: "Sign in to Canary again." }, 401);
  try {
    return await assistantApi(request, env, account);
  } catch {
    return reply({ error: "This service is unavailable. Try again in a moment." }, 503);
  }
}

export default {
  fetch(request: Request, env: Env) {
    return handleAssistantRequest(request, env);
  },
  async scheduled(controller: ScheduledController, env: Env) {
    await dailyChecks(env.CHECKS, controller.scheduledTime);
  },
};
