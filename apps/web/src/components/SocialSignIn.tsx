import type { SocialProvider } from "@turbostart/core";
import { useEffect, useState } from "react";
import { fetchSocialProviders, openSocialLogin, type SignInDestination } from "../api.ts";

function SignInMark({ provider }: { provider: SocialProvider }) {
  const svg = { width: 18, height: 18, "aria-hidden": true, fill: "currentColor" } as const;
  switch (provider) {
    case "Google":
      return (
        <svg {...svg} viewBox="0 0 18 18">
          <path
            fill="#4285F4"
            d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.71v2.26h2.91c1.7-1.57 2.69-3.88 2.69-6.61Z"
          />
          <path
            fill="#34A853"
            d="M9 18c2.43 0 4.47-.81 5.95-2.19l-2.91-2.26c-.81.54-1.84.86-3.04.86-2.34 0-4.33-1.58-5.04-3.71H.95v2.33A9 9 0 0 0 9 18Z"
          />
          <path fill="#FBBC05" d="M3.96 10.7a5.41 5.41 0 0 1 0-3.4V4.97H.95a9 9 0 0 0 0 8.06Z" />
          <path
            fill="#EA4335"
            d="M9 3.58c1.32 0 2.51.46 3.44 1.35l2.58-2.58A8.65 8.65 0 0 0 9 0 9 9 0 0 0 .95 4.97L3.96 7.3A5.36 5.36 0 0 1 9 3.58Z"
          />
        </svg>
      );
    case "GitHub":
      return (
        <svg {...svg} viewBox="0 0 16 16">
          <path d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38l-.01-1.49c-2.23.48-2.7-.95-2.7-.95-.36-.92-.89-1.17-.89-1.17-.72-.49.06-.48.06-.48.8.06 1.22.83 1.22.83.72 1.22 1.88.87 2.34.66.07-.52.28-.87.51-1.07-1.77-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.22 2.2.82a7.65 7.65 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.74.54 1.49l-.01 2.18c0 .21.15.46.55.38A8 8 0 0 0 8 0Z" />
        </svg>
      );
    case "Apple":
      return (
        <svg {...svg} viewBox="0 0 24 24">
          <path
            d="M17.05 12.54c.04 3.63 3.19 4.84 3.23 4.86-.03.09-.5 1.72-1.66 3.41-1 1.45-2.03 2.89-3.67 2.92-1.61.03-2.13-.95-3.97-.95-1.84 0-2.42.92-3.94.98-1.58.06-2.78-1.56-3.79-3.01C1.19 17.78-.39 12.36 1.72 8.7 2.77 6.88 4.65 5.73 6.69 5.7c1.55-.03 3.02 1.04 3.97 1.04.95 0 2.73-1.28 4.62-1.09.79.03 3 .32 4.42 2.4-.11.07-2.69 1.58-2.65 4.49ZM14.03 3.68C14.87 2.67 15.44 1.26 15.28 0c-1.21.05-2.68.8-3.55 1.81-.78.89-1.46 2.3-1.28 3.58 1.35.1 2.73-.69 3.58-1.71Z"
            transform="translate(1.5)"
          />
        </svg>
      );
    case "Microsoft":
      return (
        <svg {...svg} viewBox="0 0 21 21">
          <path fill="#F25022" d="M0 0h10v10H0z" />
          <path fill="#7FBA00" d="M11 0h10v10H11z" />
          <path fill="#00A4EF" d="M0 11h10v10H0z" />
          <path fill="#FFB900" d="M11 11h10v10H11z" />
        </svg>
      );
  }
}

export function socialLoginError() {
  return new URLSearchParams(window.location.search).get("social") === "failed"
    ? "Sign-in didn’t finish. Try again or use your email."
    : null;
}

interface SocialSignInProps {
  destination: SignInDestination;
  beforeStart?: () => Promise<boolean>;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onError: (message: string | null) => void;
}

export function SocialSignIn({
  destination,
  beforeStart,
  busy,
  onBusy,
  onError,
}: SocialSignInProps) {
  const [providers, setProviders] = useState<SocialProvider[]>([]);
  const [primary, ...others] = providers;
  const signup = "signup" in destination;
  useEffect(() => {
    let active = true;
    fetchSocialProviders()
      .then((choices) => {
        if (active) setProviders(choices);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  if (!primary) return null;

  async function start(provider: SocialProvider) {
    onError(null);
    onBusy(true);
    try {
      if (beforeStart && !(await beforeStart())) return;
      await openSocialLogin(provider, destination);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Couldn’t sign in. Try email instead.");
    } finally {
      onBusy(false);
    }
  }

  return (
    <div className="social-sign-in">
      <button
        type="button"
        disabled={busy}
        className="btn-secondary h-11 w-full cursor-pointer text-sm"
        onClick={() => void start(primary)}
      >
        <SignInMark provider={primary} />
        Continue with {primary}
      </button>
      {!signup && others.length > 0 && (
        <div className="social-choices">
          {others.map((provider) => (
            <button
              key={provider}
              type="button"
              disabled={busy}
              aria-label={`Continue with ${provider}`}
              className="btn-secondary min-h-11 cursor-pointer"
              onClick={() => void start(provider)}
            >
              <SignInMark provider={provider} />
              {provider}
            </button>
          ))}
        </div>
      )}
      <div className="sign-in-divider" aria-hidden="true">
        or
      </div>
    </div>
  );
}
