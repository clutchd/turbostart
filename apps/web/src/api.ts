export type OnboardingStatus =
  | "awaiting_payment"
  | "creating_sprite"
  | "bootstrapping"
  | "starting_t3"
  | "ready"
  | "failed";

export interface OnboardingView {
  readonly id: string;
  readonly handle: string;
  readonly publicUrl: string;
  readonly status: OnboardingStatus;
  readonly spriteName: string | null;
  readonly t3Version: string | null;
  readonly baselineCheckpointId: string | null;
  readonly pairing: {
    readonly pairUrl: string;
    readonly mobileAppLink: string;
    readonly expiresAt: string;
  } | null;
  readonly errorDetail: string | null;
  readonly logTail?: string;
  readonly updatedAt: string;
}

export type RecoveryAction = "health" | "restart" | "update" | "rollback" | "pair" | "retry";

export function getApiBaseUrl(): string {
  const envUrl = (import.meta as { readonly env?: Record<string, string | undefined> }).env
    ?.VITE_API_URL;
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.replace(/\/$/, "");
  }
  const host = window.location.hostname.toLowerCase();
  if (host.includes("turbostart-web-staging")) {
    return "https://turbostart-router-staging.clutchd-llc-da9.workers.dev";
  }
  if (host === "localhost" || host === "127.0.0.1") {
    return "https://turbostart-router-staging.clutchd-llc-da9.workers.dev";
  }
  return "https://api.turbostart.dev";
}

export async function checkHandleAvailability(handle: string): Promise<{
  readonly available: boolean;
  readonly handle: string;
  readonly reason?: string;
}> {
  const res = await fetch(
    `${getApiBaseUrl()}/api/public/availability?handle=${encodeURIComponent(handle)}`,
  );
  if (!res.ok) {
    return { available: true, handle };
  }
  return (await res.json()) as {
    readonly available: boolean;
    readonly handle: string;
    readonly reason?: string;
  };
}

export type SignupResponse =
  | {
      readonly mode: "comp";
      readonly onboardingId: string;
      readonly accessToken: string;
      readonly onboardingUrl: string;
    }
  | {
      readonly mode: "checkout";
      readonly onboardingId: string;
      readonly checkoutUrl: string;
    };

export async function startSignup(input: {
  readonly handle: string;
  readonly email: string;
  readonly displayName?: string;
  readonly plan?: "personal" | "business";
  readonly promoCode?: string;
}): Promise<SignupResponse> {
  const res = await fetch(`${getApiBaseUrl()}/api/public/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...input,
      plan: input.plan ?? "personal",
      returnOrigin: window.location.origin,
    }),
  });
  const payload = (await res.json().catch(() => ({}))) as Partial<SignupResponse> & {
    readonly error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error ?? `Signup failed (${res.status}).`);
  }
  return payload as SignupResponse;
}

export async function fetchOnboardingStatus(input: {
  readonly id: string;
  readonly token: string;
  readonly stripeSessionId?: string;
}): Promise<OnboardingView> {
  const params = new URLSearchParams({ token: input.token });
  if (input.stripeSessionId) params.set("session_id", input.stripeSessionId);

  const res = await fetch(
    `${getApiBaseUrl()}/api/public/onboarding/${encodeURIComponent(input.id)}?${params.toString()}`,
  );
  const payload = (await res.json().catch(() => ({}))) as {
    readonly session?: OnboardingView;
    readonly error?: string;
  };
  if (!res.ok || !payload.session) {
    throw new Error(payload.error ?? `Could not load onboarding status (${res.status}).`);
  }
  return payload.session;
}

export async function triggerOnboardingAction(input: {
  readonly id: string;
  readonly token: string;
  readonly action: RecoveryAction;
}): Promise<{
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs: number;
  readonly session: OnboardingView;
}> {
  const res = await fetch(
    `${getApiBaseUrl()}/api/public/onboarding/${encodeURIComponent(input.id)}/actions`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: input.token, action: input.action }),
    },
  );
  const payload = (await res.json().catch(() => ({}))) as {
    readonly ok?: boolean;
    readonly message?: string;
    readonly latencyMs?: number;
    readonly session?: OnboardingView;
    readonly error?: string;
  };
  if (!res.ok || !payload.session) {
    throw new Error(payload.error ?? `Action failed (${res.status}).`);
  }
  return {
    ok: payload.ok ?? true,
    message: payload.message ?? "Done.",
    latencyMs: payload.latencyMs ?? 0,
    session: payload.session,
  };
}
