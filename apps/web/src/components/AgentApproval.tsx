import { MACHINE_TIERS, MACHINE_TIER_SPECS, type MachineTier } from "@turbostart/core";
import { useEffect, useState } from "react";
import { getApiBaseUrl } from "../api.ts";
import { CloseIcon } from "./Icons.tsx";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const signInKey = "turbostart:approval-return";

// WorkOS returns to a fixed dashboard URL. Keep just the quote reference in this tab.
export function rememberApproval(nextPath?: string) {
  const id = nextPath?.startsWith("/dashboard?approval=")
    ? nextPath.slice("/dashboard?approval=".length)
    : "";
  try {
    if (uuid.test(id)) window.sessionStorage.setItem(signInKey, id + ":" + (Date.now() + 600_000));
    else window.sessionStorage.removeItem(signInKey);
  } catch {
    // Email sign-in still preserves the original link if browser storage is disabled.
  }
}

export function requestedApproval(params: URLSearchParams): string | null {
  const id = params.get("approval");
  if (id && uuid.test(id)) return id;
  if (params.get("workos") !== "success") return null;
  try {
    const [saved, expiry] = (window.sessionStorage.getItem(signInKey) ?? "").split(":");
    return saved && uuid.test(saved) && Number(expiry) > Date.now() ? saved : null;
  } catch {
    return null;
  }
}

const statusText = {
  processing: "This request is being processed. Check its status before placing another order.",
  checkout: "Checkout has started. Complete payment in Stripe to start your servers.",
  provisioning: "Approved. Your servers are being set up in the workspace.",
  rejected: "Request declined. No servers were ordered.",
  expired: "This request expired. Ask the agent for a fresh quote.",
  failed: "We couldn't confirm this order. Check the workspace before requesting another one.",
};

interface Quote {
  approvalId: string;
  workspace: string;
  requestedBy: string;
  status: "pending" | keyof typeof statusText;
  billing: "checkout" | "proration";
  machineTier: MachineTier;
  quantity: number;
  currency: "usd";
  unitAmountCents: number;
  monthlyIncreaseCents: number;
  servers: { handle: string; ownerEmail: string }[];
  sendInvite: boolean;
  expiresAt: string;
}

interface AgentApprovalProps {
  approvalId: string;
  accountEmail?: string;
  onClose: () => void;
  onComplete: (workspace: string) => void;
}

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
});

function openDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.showModal();
  return () => dialog.close();
}

async function getQuote(url: string, approvalId: string, signal: AbortSignal) {
  if (!uuid.test(approvalId)) throw new Error();
  const response = await fetch(url, {
    credentials: "include",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  if (!response.ok) throw new Error();
  const quote = (await response.json()) as Quote;
  if (
    quote.approvalId !== approvalId ||
    typeof quote.workspace !== "string" ||
    !quote.workspace ||
    typeof quote.requestedBy !== "string" ||
    !quote.requestedBy ||
    typeof quote.sendInvite !== "boolean" ||
    (quote.status !== "pending" && !Object.hasOwn(statusText, quote.status)) ||
    (quote.billing !== "checkout" && quote.billing !== "proration") ||
    !MACHINE_TIERS.includes(quote.machineTier) ||
    quote.currency !== "usd" ||
    !Number.isSafeInteger(quote.unitAmountCents) ||
    quote.unitAmountCents <= 0 ||
    !Array.isArray(quote.servers) ||
    quote.servers.length < 1 ||
    quote.servers.length > 10 ||
    quote.servers.some(
      ({ handle, ownerEmail }) =>
        typeof handle !== "string" || !handle || typeof ownerEmail !== "string" || !ownerEmail,
    ) ||
    quote.quantity !== quote.servers.length ||
    quote.monthlyIncreaseCents !== quote.quantity * quote.unitAmountCents ||
    !Number.isFinite(Date.parse(quote.expiresAt))
  )
    throw new Error();
  return quote;
}

export function AgentApproval({
  approvalId,
  accountEmail,
  onClose,
  onComplete,
}: AgentApprovalProps) {
  const url = getApiBaseUrl() + "/api/agent/approvals/" + encodeURIComponent(approvalId);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setQuote(null);
    setError(null);
    void getQuote(url, approvalId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setQuote(data);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError(
            "This request is unavailable. Check the link and sign in as the workspace owner.",
          );
      });
    return () => controller.abort();
  }, [url, approvalId, refresh]);

  useEffect(() => {
    if (busy || quote?.status !== "pending") return;
    const timer = window.setTimeout(
      () => setQuote({ ...quote, status: "expired" }),
      Date.parse(quote.expiresAt) - Date.now(),
    );
    return () => window.clearTimeout(timer);
  }, [quote, busy]);

  async function decide(decision: "approve" | "reject") {
    if (busy || error || quote?.status !== "pending" || quote.approvalId !== approvalId) return;
    if (Date.parse(quote.expiresAt) <= Date.now()) {
      setQuote({ ...quote, status: "expired" });
      return;
    }
    setBusy(decision);
    try {
      const response = await fetch(url + "/" + decision, {
        method: "POST",
        credentials: "include",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(45_000),
      });
      const result = (await response.json()) as {
        status?: string;
        mode?: string;
        checkoutUrl?: string;
      };
      if (!response.ok) throw new Error();
      if (decision === "reject" && result.status === "rejected") {
        setQuote({ ...quote, status: "rejected" });
      } else if (
        decision === "approve" &&
        quote.billing === "proration" &&
        result.mode === "prorated"
      ) {
        setQuote({ ...quote, status: "provisioning" });
        onComplete(quote.workspace);
      } else if (
        decision === "approve" &&
        quote.billing === "checkout" &&
        result.mode === "checkout" &&
        result.checkoutUrl
      ) {
        const checkout = new URL(result.checkoutUrl);
        if (
          checkout.origin !== "https://checkout.stripe.com" ||
          checkout.username ||
          checkout.password
        )
          throw new Error();
        window.location.assign(checkout.href);
        return;
      } else {
        throw new Error();
      }
    } catch {
      // A lost response can follow a successful order. Send only a GET on retry.
      setError("We couldn't confirm your decision. Check the request status before trying again.");
    }
    setBusy(null);
  }

  const pending = quote?.status === "pending";
  const checkout = quote?.billing === "checkout";
  const increase = quote && dollars.format(quote.monthlyIncreaseCents / 100);
  return (
    <dialog
      ref={openDialog}
      aria-labelledby="agent-approval-title"
      className="modal-backdrop fixed inset-0 flex h-dvh max-h-none w-full max-w-none items-center justify-center p-4 text-inherit backdrop:bg-transparent"
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="modal-panel surface-modal unbroken w-full max-w-[480px] space-y-5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="agent-approval-title" className="font-display text-[var(--ink-primary)]">
              Review server request
            </h2>
            {accountEmail && <p className="mt-1">Signed in as {accountEmail}</p>}
          </div>
          <button
            type="button"
            aria-label="Close review"
            disabled={!!busy}
            className="btn-ghost size-8 cursor-pointer"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>
        {quote && (
          <>
            <p>
              Agent <bdi className="font-medium text-[var(--ink-primary)]">{quote.requestedBy}</bdi>{" "}
              requested {quote.quantity === 1 ? "one server" : quote.quantity + " servers"} in{" "}
              <strong>{quote.workspace}</strong>.
            </p>
            <div className="surface-well px-4">
              <ul aria-label="Server assignments">
                {quote.servers.map(({ handle, ownerEmail }) => (
                  <li key={handle} className="hairline-b py-3">
                    <p className="font-mono text-[var(--ink-primary)]">{handle}.turbostart.dev</p>
                    <p>Assigned to {ownerEmail}</p>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center justify-between gap-2 py-3">
                <span>
                  {quote.quantity} × {MACHINE_TIER_SPECS[quote.machineTier].label} at{" "}
                  {dollars.format(quote.unitAmountCents / 100)}/mo
                </span>
                <strong className="text-base text-[var(--ink-primary)]">+{increase}/mo</strong>
              </div>
            </div>
            {pending && !error && (
              <div className="space-y-2">
                {quote.sendInvite && (
                  <p>Teammates assigned a server will receive an email invitation.</p>
                )}
                <p>
                  {checkout
                    ? "Review the final total in Stripe. Hosting starts after payment."
                    : "Approving updates your subscription immediately. Stripe prorates the rest of this billing cycle."}{" "}
                  Monthly prices are in USD before taxes, credits and discounts.
                </p>
                <p className="text-[var(--ink-muted)]">
                  Request expires at{" "}
                  <time dateTime={quote.expiresAt}>
                    {new Date(quote.expiresAt).toLocaleTimeString(undefined, {
                      hour: "numeric",
                      minute: "2-digit",
                      timeZoneName: "short",
                    })}
                  </time>
                  .
                </p>
              </div>
            )}
            {quote.status !== "pending" && !error && (
              <p role="status">{statusText[quote.status]}</p>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-[var(--danger-fg)]">
            {error}
          </p>
        )}
        {!quote && !error ? (
          <p role="status">Loading request…</p>
        ) : (
          <div className="flex flex-wrap justify-end gap-2">
            {pending && !error ? (
              <>
                <button
                  type="button"
                  disabled={!!busy}
                  className="btn-secondary h-11 cursor-pointer px-4 disabled:opacity-60"
                  onClick={() => void decide("reject")}
                >
                  {busy === "reject" ? "Declining…" : "Decline"}
                </button>
                <button
                  type="button"
                  disabled={!!busy}
                  className="btn-primary h-11 grow cursor-pointer px-4 disabled:opacity-60"
                  onClick={() => void decide("approve")}
                >
                  {busy === "approve"
                    ? "Approving…"
                    : checkout
                      ? "Continue to Stripe"
                      : "Approve +" + increase + "/mo"}
                </button>
              </>
            ) : (
              <>
                {(error || quote?.status === "processing" || quote?.status === "checkout") && (
                  <button
                    type="button"
                    className="btn-secondary h-11 cursor-pointer px-4"
                    onClick={() => setRefresh((n) => n + 1)}
                  >
                    Check status
                  </button>
                )}
                <button
                  type="button"
                  className="btn-primary h-11 cursor-pointer px-4"
                  onClick={onClose}
                >
                  Close
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}
