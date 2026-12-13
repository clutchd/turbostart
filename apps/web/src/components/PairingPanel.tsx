import { OFFICIAL_MOBILE_APPS, T3_ADD_ENVIRONMENT_URL } from "@turbostart/core";
import { useEffect, useRef, useState } from "react";
import type { PairingLink } from "../api.ts";
import { ArrowUpRightIcon, CopyIcon, PhoneIcon, QrIcon, RefreshIcon } from "./Icons.tsx";
import { QrCode } from "./QrCode.tsx";

interface PairingPanelProps {
  readonly pairing: PairingLink | null;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly setup?: boolean;
}

export function AppDownload() {
  const android = /Android/i.test(navigator.userAgent);
  const apple =
    /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return (
    <>
      {!android && (
        <a
          href={OFFICIAL_MOBILE_APPS.ios}
          target="_blank"
          rel="noreferrer"
          className="text-link whitespace-nowrap"
        >
          the App Store
        </a>
      )}
      {!apple && !android && " or "}
      {!apple && (
        <a
          href={OFFICIAL_MOBILE_APPS.android}
          target="_blank"
          rel="noreferrer"
          className="text-link whitespace-nowrap"
        >
          Google Play
        </a>
      )}
    </>
  );
}

export function PairingPanel({ pairing, refreshing, onRefresh, setup }: PairingPanelProps) {
  const [now, setNow] = useState(Date.now);
  const [showQr, setShowQr] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "manual">("idle");
  const expires = pairing ? Date.parse(pairing.expiresAt) : 0;
  const Heading = setup ? "h1" : "h3";
  const heading = setup ? "Your workspace is ready." : "Connect to T3 Code";
  const panelRef = useRef<HTMLDivElement>(null);
  const qrRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (showQr) qrRef.current?.scrollIntoView({ block: "center" });
  }, [showQr]);

  useEffect(() => {
    if (!setup) panelRef.current?.scrollIntoView({ block: "nearest" });
  }, [setup, expires]);

  useEffect(() => {
    if (!Number.isFinite(expires) || expires <= now) return;
    const check = () => setNow(Date.now());
    const timer = window.setTimeout(check, expires - Date.now());
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pageshow", check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", check);
    };
  }, [expires, now]);

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopyState("copied");
    } catch {
      setCopyState("manual");
    }
  }

  if (!pairing || !(expires > now)) {
    return (
      <div ref={panelRef} className="pairing-panel">
        <Heading className="font-display text-xl">{heading}</Heading>
        <p role="status" className="mt-2 text-sm text-[var(--ink-secondary)]">
          {refreshing
            ? "Preparing your link…"
            : pairing
              ? "This pairing link expired. Get a new one to connect to the same workspace."
              : "Get a pairing link to open your workspace in T3 Code or a browser."}
        </p>
        <button
          type="button"
          disabled={refreshing}
          onClick={onRefresh}
          className="btn-primary mt-5 min-h-11 cursor-pointer px-4 disabled:opacity-60"
        >
          <RefreshIcon /> {refreshing ? "Preparing link…" : "Get a new link"}
        </button>
      </div>
    );
  }

  return (
    <div ref={panelRef} className="pairing-panel pairing-active">
      <div className="min-w-0">
        <Heading className="font-display text-xl leading-tight">{heading}</Heading>
        <p
          className="pairing-phone mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]"
          role="status"
        >
          {copyState === "idle" ? (
            <>
              Install T3 Code from <AppDownload /> if you need it. Then copy your link to pair this
              phone.
            </>
          ) : (
            <>
              {copyState === "copied" && (
                <strong className="text-[var(--signal-fg)]">Link copied. </strong>
              )}
              In T3 Code, choose <strong>Add environment</strong> and paste the link into{" "}
              <strong>Address</strong>. The code fills in automatically. Tap{" "}
              <span aria-label="the checkmark">✓</span> to connect.
            </>
          )}
        </p>
        <p className="pairing-desktop mt-2 max-w-[48ch] text-sm leading-relaxed text-[var(--ink-secondary)]">
          In T3 Code on your phone, choose <strong>Add environment</strong> and scan this QR code.
          You can also open your workspace in this browser.
        </p>
        {copyState === "manual" && (
          <label className="mt-3 block text-sm">
            Select and copy this private link
            <input
              className="field-input mt-2 h-11 w-full px-3"
              readOnly
              value={pairing.pairUrl}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
        )}
        <div className="pairing-actions">
          {copyState === "idle" ? (
            <button
              type="button"
              className="btn-primary pairing-phone cursor-pointer"
              onClick={() => void copyLink(pairing.pairUrl)}
            >
              <CopyIcon /> Copy pairing link
            </button>
          ) : (
            <a href={T3_ADD_ENVIRONMENT_URL} className="btn-primary pairing-phone">
              <PhoneIcon /> Open T3 Code
            </a>
          )}
          <a href={pairing.pairUrl} target="_blank" rel="noreferrer" className="btn-secondary">
            Open in browser <ArrowUpRightIcon />
          </a>
        </div>
        <div className="-ml-2 mt-1 flex flex-wrap items-center text-[13px]">
          <button
            type="button"
            className={`btn-ghost min-h-11 cursor-pointer gap-1.5 px-2 ${copyState === "idle" ? "pairing-desktop" : ""}`}
            onClick={() => void copyLink(pairing.pairUrl)}
          >
            <CopyIcon /> {copyState === "copied" ? "Copy again" : "Copy link"}
          </button>
          <button
            type="button"
            className="btn-ghost min-h-11 cursor-pointer gap-1.5 px-2 disabled:opacity-60"
            onClick={onRefresh}
            disabled={refreshing}
          >
            <RefreshIcon /> {refreshing ? "Preparing…" : "New link"}
          </button>
          <button
            type="button"
            className="btn-ghost pairing-phone min-h-11 cursor-pointer gap-1.5 px-2"
            aria-expanded={showQr}
            onClick={() => setShowQr(!showQr)}
          >
            <QrIcon /> {showQr ? "Hide QR" : "QR code"}
          </button>
        </div>
        {copyState === "copied" && (
          <p role="status" className="pairing-desktop mb-2 text-[13px] text-[var(--signal-fg)]">
            Link copied. Paste it into Address under Add environment in T3 Code.
          </p>
        )}
        <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
          Keep this link private. It expires at{" "}
          {new Date(expires).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.
        </p>
        <p
          className={`mt-3 text-[13px] text-[var(--ink-secondary)] ${copyState === "idle" ? "pairing-desktop" : ""}`}
        >
          Get T3 Code on <AppDownload />.
        </p>
      </div>
      <div ref={qrRef} className={`pairing-code ${showQr ? "" : "pairing-desktop"}`}>
        <QrCode value={pairing.pairUrl} size={setup ? 208 : 168} />
        <p className="pairing-phone mt-3 text-center text-xs text-[var(--ink-secondary)]">
          Choose Add environment in T3 Code on your other device to scan this code.
        </p>
      </div>
    </div>
  );
}
