import * as S from "effect/Schema";

export interface ClientOptions {
  token?: string;
  stage?: "prod" | "canary" | "staging";
  readOnly?: boolean;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined };

export class ClientError extends Error {}

export function decode<A>(schema: S.ConstraintDecoder<A>, data: S.Json): A {
  try {
    return S.decodeUnknownSync(schema)(data);
  } catch {
    throw new ClientError("Unexpected TurboStart response. Check the dashboard before retrying.");
  }
}

function failure(status: number) {
  switch (status) {
    case 400:
    case 422:
      return "Request rejected. Check the workspace, server names, assignments and plan.";
    case 401:
      return "Sign-in failed. Check TURBOSTART_TOKEN and the selected environment.";
    case 403:
      return "Access denied. Check the token scopes and workspace permissions.";
    case 404:
      return "No matching resource in this workspace.";
    case 409:
      return "The request conflicts with current workspace state. Refresh before retrying.";
    case 429:
      return "Too many requests. Wait before retrying.";
    default:
      return "TurboStart returned HTTP " + status + ". Check the dashboard before retrying.";
  }
}

interface RequestOptions {
  method?: "GET" | "PATCH" | "POST" | "DELETE";
  body?: unknown;
  public?: boolean;
  acceptApproval?: boolean;
}

export function createApi(options: ClientOptions) {
  if (
    options.stage !== undefined &&
    options.stage !== "prod" &&
    options.stage !== "canary" &&
    options.stage !== "staging"
  ) {
    throw new ClientError("Choose prod or canary.");
  }
  const canary = options.stage === "canary" || options.stage === "staging";
  const base = canary ? "https://api.canary.turbostart.dev" : "https://api.turbostart.dev";
  const dashboardUrl = canary
    ? "https://canary.turbostart.dev/dashboard"
    : "https://turbostart.dev/dashboard";
  const token = options.token ?? process.env.TURBOSTART_TOKEN;
  const accessToken = canary ? process.env.TURBOSTART_CF_ACCESS_TOKEN?.trim() : undefined;

  async function request(path: string, config: RequestOptions = {}) {
    const headers = new Headers({ Accept: "application/json" });
    if (!config.public) {
      if (!token || !/^ts_agent_[a-f0-9]{64}$/.test(token)) {
        throw new ClientError(
          "Set TURBOSTART_TOKEN to a workspace agent token from the dashboard.",
        );
      }
      headers.set("Authorization", "Bearer " + token);
    }
    if (accessToken) {
      if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(accessToken)) {
        throw new ClientError(
          "Set TURBOSTART_CF_ACCESS_TOKEN to the raw Canary Cloudflare Access JWT.",
        );
      }
      headers.set("Cookie", "CF_Authorization=" + accessToken);
    }
    if (config.body) headers.set("Content-Type", "application/json");
    try {
      const response = await (options.fetch ?? fetch)(base + "/api" + path, {
        headers,
        method: config.method ?? "GET",
        body: config.body ? JSON.stringify(config.body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(90_000),
      });
      if (canary && response.status >= 300 && response.status < 400) {
        throw new ClientError(
          "Canary redirected the request. Sign in through Cloudflare Access and refresh TURBOSTART_CF_ACCESS_TOKEN.",
        );
      }
      if (!response.ok && !(config.acceptApproval && response.status === 402)) {
        throw new ClientError(failure(response.status));
      }
      return { status: response.status, data: S.decodeUnknownSync(S.Json)(await response.json()) };
    } catch (error) {
      if (error instanceof ClientError) throw error;
      throw new ClientError(
        "No usable response from TurboStart. Check the dashboard before retrying.",
      );
    }
  }

  async function send<A>(schema: S.ConstraintDecoder<A>, path: string, config?: RequestOptions) {
    const result = await request(path, config);
    return decode(schema, result.data);
  }

  function guard<T>(result: T): T {
    const text = JSON.stringify(result);
    if (
      [token, accessToken].some((secret) => secret && text.includes(secret)) ||
      /ts_agent_[0-9a-f]+|https:\/\/(?:checkout|billing)\.stripe\.com\/|#token=/i.test(text)
    ) {
      throw new ClientError("Sensitive response withheld. Check the TurboStart dashboard.");
    }
    return result;
  }

  return { request, send, dashboardUrl, guard };
}

export type Api = ReturnType<typeof createApi>;
