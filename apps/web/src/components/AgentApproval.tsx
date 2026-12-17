import { MACHINE_TIER_SPECS, MachineTier } from "@turbostart/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";
import { getApiBaseUrl, serverDomain } from "../api.ts";
import { CloseIcon } from "./Icons.tsx";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function requestedApproval(params: URLSearchParams): string | null {
  const id = params.get("approval");
  return id && uuid.test(id) ? id : null;
}

const statusText = {
  processing: "This request is being processed. Check its status before placing another order.",
  checkout: "Checkout has started. Complete payment in Stripe to start your servers.",
  provisioning: "Approved. Your servers are being set up in the workspace.",
  rejected: "Request declined. No servers were ordered.",
  expired: "This request expired. Ask the agent for a fresh quote.",
  failed: "We couldn't confirm this order. Check the workspace before requesting another one.",
};

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

const QuoteSchema = Schema.Struct({
  approvalId: Schema.String,
  workspace: NonEmptyString,
  requestedBy: NonEmptyString,
  status: Schema.Literals([
    "pending",
    "processing",
    "checkout",
    "provisioning",
    "rejected",
    "expired",
    "failed",
  ]),
  billing: Schema.Literals(["checkout", "proration"]),
  machineTier: MachineTier,
  quantity: Schema.Number,
  currency: Schema.Literal("usd"),
  unitAmountCents: Schema.Number.check(
    Schema.makeFilter((value) => Number.isSafeInteger(value) && value > 0),
  ),
  monthlyIncreaseCents: Schema.Number,
  servers: Schema.Array(
    Schema.Struct({
      handle: NonEmptyString,
      ownerEmail: NonEmptyString,
    }),
  ).check(Schema.isBetweenLength(1, 10)),
  sendInvite: Schema.Boolean,
  expiresAt: Schema.String.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value)))),
});

type Quote = typeof QuoteSchema.Type;

const DecisionResultSchema = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(Schema.String),
  checkoutUrl: Schema.optionalKey(Schema.String),
});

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
  const decoded = Schema.decodeUnknownOption(QuoteSchema)(await response.json());
  if (Option.isNone(decoded)) throw new Error();
  const quote = decoded.value;
  if (
    quote.approvalId !== approvalId ||
    quote.quantity !== quote.servers.length ||
    quote.monthlyIncreaseCents !== quote.quantity * quote.unitAmountCents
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
      const decoded = Schema.decodeUnknownOption(DecisionResultSchema)(await response.json());
      if (!response.ok || Option.isNone(decoded)) throw new Error();
      const result = decoded.value;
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
                    <p className="font-mono text-[var(--ink-primary)]">
                      {handle}.{serverDomain()}
                    </p>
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
