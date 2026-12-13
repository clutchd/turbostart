import { expect, test } from "bun:test";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { readSessionCookie, withSessionCookies } from "./auth.ts";
import { buildUpstreamRequest } from "./routing.ts";

const host = "https://api.turbostart.dev";
const request = (cookie: string) => new Request(host, { headers: { cookie } });

test("a fresh host-only session wins over migrated cookies in either order", () => {
  const fresh = "__Host-turbostart_session=fresh";
  const legacy = "turbostart_session=legacy";
  for (const header of [`${fresh}; ${legacy}`, `${legacy}; ${fresh}`]) {
    expect(readSessionCookie(request(header))?.value).toBe("fresh");
  }
  expect(readSessionCookie(request(legacy))?.value).toBe("legacy");
  for (const header of [
    `${legacy}; turbostart_session=other`,
    `${legacy}; __Host-turbostart_session=`,
    `${legacy}; __Host-turbostart_session=%GG`,
    `${fresh}; ${legacy}; __Host-turbostart_session=other`,
  ]) {
    expect(readSessionCookie(request(header))).toBeUndefined();
  }
});

test("the Worker sets or clears the host session and retires both old cookie scopes", () => {
  for (const token of ["fresh", null]) {
    const response = withSessionCookies(Response.json({}), request(""), token, "turbostart.dev");
    const wire = HttpServerResponse.toWeb(HttpServerResponse.fromWeb(response));
    const [current, oldHost, oldDomain] = wire.headers.getSetCookie();
    expect(current).toStartWith(`__Host-turbostart_session=${token ?? ""};`);
    expect(current).toContain("Path=/");
    expect(current).toContain("Secure");
    expect(current).toContain("HttpOnly");
    expect(current).not.toContain("Domain=");
    expect(current?.includes("Max-Age=0")).toBe(token === null);
    expect(oldHost).toStartWith("turbostart_session=;");
    expect(oldHost).toContain("Max-Age=0");
    expect(oldHost).not.toContain("Domain=");
    expect(oldDomain).toStartWith("turbostart_session=;");
    expect(oldDomain).toContain("Max-Age=0");
    expect(oldDomain).toContain("Domain=turbostart.dev");
  }
});

test("local HTTP can persist a stage session and tenant proxying strips both generations", () => {
  const local = new Request("http://localhost:8787");
  const response = withSessionCookies(Response.json({}), local, "active", "turbostart.dev", "test");
  const cookies = response.headers.getSetCookie();
  expect(cookies).toHaveLength(1);
  expect(cookies[0]).not.toContain("Secure");
  const cookie = cookies[0]!.split(";")[0]!;
  expect(readSessionCookie(request(cookie), "test")?.value).toBe("active");
  expect(readSessionCookie(request(cookie), "prod")).toBeUndefined();
  const upstream = buildUpstreamRequest(
    request(`t3_session_abc=device; __Host-turbostart_session=fresh; ${cookie}`),
    "https://tenant.example.org",
  );
  expect(upstream.headers.get("cookie")).toBe("t3_session_abc=device");
});
