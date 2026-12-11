interface ArchitecturePreviewProps {
  readonly handle: string;
}

const QR_MATRIX = [
  "1111101011111",
  "1000100110001",
  "1010101010101",
  "1000101110001",
  "1111101011111",
  "0000001100000",
  "1011010011011",
  "0010101100100",
  "1111100110110",
  "1000101001001",
  "1010101110101",
  "1000100011010",
  "1111101010111",
] as const;

export function ArchitecturePreview({ handle }: ArchitecturePreviewProps) {
  const host = `${handle}.turbostart.dev`;
  const spriteName = `ts-${handle}`;

  return (
    <div className="grid divide-y divide-[var(--border)] border-t border-[var(--border)] bg-[var(--surface)] md:grid-cols-3 md:divide-x md:divide-y-0">
      {/* 1. Official Mobile / Desktop App */}
      <div className="flex flex-col justify-between p-6">
        <div>
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
              Step 01 · Your Phone
            </span>
            <span className="font-mono text-[11px] text-[var(--ink-muted)]">iOS / Android</span>
          </div>
          <h3 className="mt-3 text-[15px] font-semibold text-[var(--ink)]">Official T3 Code app</h3>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
            Download the real app from the App Store or Google Play and scan your one-time QR code.
          </p>
        </div>

        <div className="mt-5 flex items-center gap-4 rounded-[4px] border border-[var(--border)] bg-[var(--surface-subtle)] p-3.5">
          <div
            className="grid shrink-0 gap-[1.5px] rounded-[3px] border border-[var(--border)] bg-[var(--surface)] p-2"
            style={{ gridTemplateColumns: `repeat(${QR_MATRIX[0].length}, 4px)` }}
            aria-hidden="true"
          >
            {QR_MATRIX.flatMap((row, r) =>
              row.split("").map((cell, c) => (
                <span
                  key={`${r}-${c}`}
                  className="h-[4px] w-[4px]"
                  style={{
                    backgroundColor: cell === "1" ? "var(--ink)" : "transparent",
                  }}
                />
              )),
            )}
          </div>
          <div className="min-w-0">
            <div className="font-mono text-[11px] text-[var(--ink-muted)]">Pair once</div>
            <div className="mt-1 truncate font-mono text-[12px] font-medium text-[var(--ink)]">
              t3code://pair
            </div>
            <div className="mt-1 font-mono text-[11px] text-[var(--ink-muted)]">
              Expires in 30m · encrypted
            </div>
          </div>
        </div>
      </div>

      {/* 2. Private Link + Edge Proxy */}
      <div className="flex flex-col justify-between p-6">
        <div>
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
              Step 02 · Your Link
            </span>
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--signal)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--signal)]" />
              TLS ready
            </span>
          </div>
          <h3 className="mt-3 text-[15px] font-semibold text-[var(--ink)]">Friendly private URL</h3>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
            No IP addresses, ports, or DNS records to touch. Your link wakes your server in ~300ms.
          </p>
        </div>

        <div className="mt-5 space-y-2 rounded-[4px] border border-[var(--border)] bg-[var(--surface-subtle)] p-3.5 font-mono text-[12px]">
          <div className="flex items-center gap-2 text-[var(--ink-muted)]">
            <span className="text-[var(--signal)]">https://</span>
            <span className="truncate font-medium text-[var(--ink)]">{host}</span>
          </div>
          <div className="flex items-center justify-between border-t border-[var(--border)] pt-2 text-[11px] text-[var(--ink-muted)]">
            <span>HTTP + WebSockets</span>
            <span>Cloudflare edge</span>
          </div>
        </div>
      </div>

      {/* 3. Dedicated Isolated Cloud Server */}
      <div className="flex flex-col justify-between p-6">
        <div>
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
              Step 03 · Your Server
            </span>
            <span className="font-mono text-[11px] text-[var(--ink-muted)]">Isolated VM</span>
          </div>
          <h3 className="mt-3 text-[15px] font-semibold text-[var(--ink)]">
            Private box, your AI accounts
          </h3>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
            Sign in with your own Claude, ChatGPT/Codex, or Gemini subscription right on your box.
          </p>
        </div>

        <div className="mt-5 space-y-1.5 rounded-[4px] border border-[var(--border)] bg-[var(--surface-subtle)] p-3.5 font-mono text-[11px]">
          <div className="flex items-center justify-between">
            <span className="text-[var(--ink-muted)]">box</span>
            <span className="truncate text-[var(--ink)]">{spriteName}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[var(--ink-muted)]">runtime</span>
            <span className="text-[var(--ink)]">official t3 · :3773</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[var(--ink-muted)]">snapshot</span>
            <span className="text-[var(--ink)]">baseline (300ms rollback)</span>
          </div>
        </div>
      </div>
    </div>
  );
}
