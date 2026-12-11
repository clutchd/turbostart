import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { makeCloudflareDnsLayer, makeDnsNoopLayer } from "./dns";
import { encodeRemoteBash, makeExeDryRunLayer, makeExeLiveLayer, parseNdjsonOutput } from "./exe";
import { destroyServer, provisionUserServer, sanitizeHandle, vmNameForHandle } from "./provisioner";

describe("@turbostart/provisioner blueprint & provisioner", () => {
  test("sanitizes user handles into DNS-safe exe.dev VM names", () => {
    expect(sanitizeHandle("Jake's Ops!")).toBe("jake-s-ops");
    expect(vmNameForHandle("Jake")).toBe("t3-jake");
  });

  test("parses exe.dev NDJSON streams including 30s blank keepalives", async () => {
    const raw = [
      `{"stdout":"${Buffer.from("ready\n").toString("base64")}"}`,
      "",
      `{"stderr":"${Buffer.from("note\n").toString("base64")}"}`,
      `{"exit_code":0}`,
    ].join("\n");

    const parsed = await Effect.runPromise(parseNdjsonOutput(raw));
    expect(parsed).toEqual({ stdout: "ready\n", stderr: "note\n", exitCode: 0 });
  });

  test("base64-encodes multi-line setup scripts cleanly across two shell layers", () => {
    const cmd = encodeRemoteBash("t3-jake", "echo 'hi'\n");
    expect(cmd.startsWith('ssh t3-jake "echo ')).toBe(true);
    expect(cmd.endsWith(' | base64 -d | bash -euo pipefail"')).toBe(true);
  });

  test("provisions VM, DNS-only Cloudflare CNAME, wildcard domain, and both pairing methods", async () => {
    const exeCalls: string[] = [];
    const cfBodies: Array<{ method: string; url: string; body: string | null }> = [];

    const mockExeFetch: typeof fetch = Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const body = String(init?.body ?? "");
        exeCalls.push(body);

        if (body.startsWith("ssh t3-jake")) {
          const b64 = body.match(/echo ([A-Za-z0-9+/=]+) \|/)?.[1] ?? "";
          const script = Buffer.from(b64, "base64").toString("utf8");
          let out = "0.1.15\n";
          if (script.includes("t3 auth pairing create")) {
            out = JSON.stringify({
              id: "pair_1",
              credential: "tok_abc123",
              label: "Jake Phone",
              scopes: ["orchestration:operate"],
              expiresAt: "2026-12-12T00:00:00.000Z",
              pairUrl: "https://jake.t3host.dev/pair#token=tok_abc123",
            });
          } else if (script.includes("t3 connect --for")) {
            out = JSON.stringify({
              requestId: "req_1",
              status: "pending",
              code: "K4M9-PQ2R",
              for: "j***@citymechanical.com",
              expiresAt: "2026-12-18T00:00:00.000Z",
            });
          }
          const ndjson = [
            `{"stdout":"${Buffer.from(out).toString("base64")}"}`,
            `{"exit_code":0}`,
          ].join("\n");
          return new Response(ndjson, { status: 200 });
        }

        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      { preconnect: fetch.preconnect },
    );

    const mockCfFetch: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : null;
        cfBodies.push({ method, url, body });

        if (method === "GET") {
          return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true, result: { id: "cf_rec_1" } }), {
          status: 200,
        });
      },
      { preconnect: fetch.preconnect },
    );

    const layer = Layer.merge(
      makeExeLiveLayer({ token: "exe1.test", fetchImpl: mockExeFetch }),
      makeCloudflareDnsLayer({ apiToken: "cf_tok", zoneId: "zone_1", fetchImpl: mockCfFetch }),
    );

    const result = await Effect.runPromise(
      provisionUserServer({
        handle: "jake",
        displayName: "Jake",
        email: "jake@citymechanical.com",
        providerMode: "byo",
        pairingStrategy: "both",
        customBaseDomain: "t3host.dev",
      }).pipe(Effect.provide(layer)),
    );

    expect(result.vmName).toBe("t3-jake");
    expect(result.friendlyUrl).toBe("https://jake.t3host.dev");
    expect(result.customDomain).toBe("jake.t3host.dev");
    expect(result.directPairing?.mobileDeepLink).toStartWith("t3code://pair?pairingUrl=");
    expect(result.connectRequest?.code).toBe("K4M9-PQ2R");

    expect(exeCalls[0]).toBe("new --name=t3-jake --image=exeuntu26");
    expect(exeCalls).toContain("share port t3-jake 3773");
    expect(exeCalls).toContain("share set-public t3-jake");
    expect(exeCalls).toContain("domain add --wildcard t3-jake jake.t3host.dev");

    const createCall = cfBodies.find((c) => c.method === "POST");
    expect(createCall?.body).toContain('"proxied":false');
    expect(createCall?.body).toContain('"content":"t3-jake.exe.xyz"');
  });

  test("dry-run layer records full lifecycle including destroy without external calls", async () => {
    const log: string[] = [];
    const layer = Layer.merge(makeExeDryRunLayer(log), makeDnsNoopLayer(log));

    const res = await Effect.runPromise(
      provisionUserServer({
        handle: "ops",
        displayName: "Ops Manager",
        email: "ops@citymechanical.com",
        providerMode: "managed",
        pairingStrategy: "direct",
        customBaseDomain: "example.com",
      }).pipe(Effect.provide(layer)),
    );

    await Effect.runPromise(
      destroyServer({ vmName: res.vmName, customDomain: res.customDomain }).pipe(
        Effect.provide(layer),
      ),
    );

    expect(res.dryRun).toBe(true);
    expect(log).toContain("domain add --wildcard t3-ops ops.example.com");
    expect(log).toContain("dns delete CNAME ops.example.com");
    expect(log).toContain("rm t3-ops");
  });
});
