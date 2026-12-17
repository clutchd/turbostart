import { applicationIds, applications, type Assistant } from "@turbostart/core";
import * as Match from "effect/Match";
import {
  ArrowUpRight,
  Check,
  Clock3,
  Copy,
  Download,
  FolderOpen,
  HardDrive,
  Link2,
  Monitor,
  ShieldCheck,
} from "lucide-react";
import { useRef, useState } from "react";
import { backup, restore, type Host } from "./data.ts";

type Settings = {
  host: Host;
  state: Assistant;
  save: (next: Assistant) => Promise<boolean>;
  home: () => void;
};
export function Daily({ state, host, save, home }: Settings) {
  const [time, setTime] = useState(state.daily?.time ?? "08:00");
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const local = host.kind === "local";
  return (
    <>
      <h1>Daily check</h1>
      <p className="ea-lead">
        Get a fresh list of staples you might be running low on, ready when you open your assistant.
      </p>
      <form
        className="ea-sheet ea-pad"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await save({ ...state, daily: { time, zone } })) home();
        }}
      >
        <div className="ea-icon lilac">
          <Clock3 />
        </div>
        <h2>
          <label htmlFor="check-time">When should I check?</label>
        </h2>
        <div className="ea-actions">
          <input
            type="time"
            id="check-time"
            value={time}
            required
            onChange={(e) => setTime(e.target.value)}
          />
          <span>{zone.replaceAll("_", " ")}</span>
        </div>
        <p>
          Check off a purchase, then choose how often you buy it. I’ll suggest repeats here. Nothing
          goes on the list without your approval.
        </p>
        {host.kind === "device" ? (
          <p role="alert">Reconnect to Canary or start your Linux copy to schedule a check.</p>
        ) : (
          <p className="ea-note">
            <ShieldCheck />
            {host.offline
              ? "This copy checks while the page is open. Run Start.sh to check in the background."
              : local
                ? "Your computer runs the check while the assistant is open. Leave the server running to check in the background."
                : "Turning this on saves your groceries, tasks, preferences and routine to your Canary account. Turn it off to remove that copy and keep the list in this browser."}
          </p>
        )}
        <div className="ea-actions">
          <button className="ea-btn" disabled={host.kind === "device" || !time}>
            {state.daily ? "Save time" : "Turn on daily check"}
          </button>
          {state.daily && (
            <button
              type="button"
              className="ea-text"
              onClick={async () => {
                if (await save({ ...state, daily: null })) home();
              }}
            >
              Turn off
            </button>
          )}
        </div>
      </form>
    </>
  );
}
export function Setup({ state, host, save, home }: Settings) {
  const [copied, setCopied] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Assistant>();
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const local = host.kind === "local";
  const mcp = "https://connect.composio.dev/mcp";
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That didn’t work. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h1>My setup</h1>
      <p className="ea-lead">Keep the basics simple. Add your own tools whenever you’re ready.</p>
      <section className="ea-sheet ea-pad">
        <div className="ea-icon lilac">
          <HardDrive />
        </div>
        <h2>
          {local ? "On your computer" : state.daily ? "Saved on Canary" : "Saved in this browser"}
        </h2>
        <p>
          {host.offline
            ? "Edits to this copy stay in this browser. Back up your changes before switching computers. Restore the saved file in any other copy."
            : local
              ? "Your list and routine live in assistant.json. Keep this folder to move to a new computer."
              : "Move your lists, settings and daily check to your own computer. Open Turbostart.html to use it offline, or run Start.sh on Linux for background checks."}
        </p>
        <div className="ea-actions">
          <button
            className="ea-btn"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await backup(state, local);
                setNotice(
                  local
                    ? "Your setup file is ready."
                    : "Unzip the folder and double-click Turbostart.html. Background checks on Linux need Node.js 22 or Bun.",
                );
              })
            }
          >
            <Download />
            {local ? "Back up my setup" : "Download my assistant"}
          </button>
          <button
            className="ea-btn secondary"
            disabled={busy}
            onClick={() => file.current?.click()}
          >
            <FolderOpen />
            Restore
          </button>
        </div>
        <input
          type="file"
          ref={file}
          hidden
          accept=".json,.zip"
          onChange={(e) => {
            const input = e.target.files?.[0];
            e.target.value = "";
            if (input)
              void run(async () => {
                setPending(undefined);
                setPending(await restore(input));
              });
          }}
        />
        <p className="ea-small">
          Mailbox scans, account credentials and chat history stay out of the download.
        </p>
        {pending && (
          <div className="ea-suggest">
            <h3>Replace this setup?</h3>
            <p>
              {pending.items.length} grocery items · {applications[pending.application].name} ·{" "}
              {pending.daily?.time ?? "No daily check"}
            </p>
            {pending.daily && host.kind !== "local" && (
              <p>Restoring keeps the daily check off until you set a time here.</p>
            )}
            {state.daily && !local && (
              <p>This will turn off your current check and delete the copy on Canary.</p>
            )}
            <div className="ea-actions">
              <button
                className="ea-btn"
                onClick={async () => {
                  if (await save({ ...pending, daily: local ? pending.daily : null })) home();
                }}
              >
                Restore setup
              </button>
              <button className="ea-text" onClick={() => setPending(undefined)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {error && (
          <p className="ea-error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="ea-status">
            {notice}
          </p>
        )}
      </section>
      <section className="ea-sheet ea-pad">
        <h2>AI help</h2>
        {local ? (
          <>
            <p>
              {host.ai
                ? "Your Linux copy uses the model set on your computer."
                : "Your lists work offline. Follow Read-me.txt to use your own model through the Linux app."}
            </p>
            {host.ai && (
              <button
                className="ea-btn secondary"
                onClick={() => save({ ...state, model: state.model === "off" ? "llama" : "off" })}
              >
                {state.model === "off" ? "Enable my model" : "Turn AI off"}
              </button>
            )}
          </>
        ) : (
          <>
            <p>
              Choose how to sort notes and suggest tasks. Only the note you send goes to Cloudflare
              Workers AI.
            </p>
            <div className="ea-options">
              {(["llama", "granite", "off"] as const).map((value) => (
                <button
                  key={value}
                  aria-pressed={(state.model ?? "llama") === value}
                  onClick={() => save({ ...state, model: value })}
                >
                  {(state.model ?? "llama") === value && <Check />}
                  {Match.value(value).pipe(
                    Match.when("llama", () => "Meta Llama"),
                    Match.when("granite", () => "IBM Granite"),
                    Match.when("off", () => "Off"),
                    Match.exhaustive,
                  )}
                </button>
              ))}
            </div>
          </>
        )}
      </section>
      <section className="ea-sheet ea-pad">
        <div className="ea-icon">
          <Monitor />
        </div>
        <h2>Choose a companion app</h2>
        <p>
          The everyday tools work on their own. For conversations with your AI, open the same folder
          with a second app on Linux.
        </p>
        <div className="ea-options">
          {applicationIds.map((id) => (
            <button
              key={id}
              aria-pressed={state.application === id}
              onClick={() => save({ ...state, application: id })}
            >
              {state.application === id && <Check />}
              {id === "builtin" ? "Just the basics" : applications[id].name}
            </button>
          ))}
        </div>
        {state.application !== "builtin" && (
          <p className="ea-small">
            Install{" "}
            <a
              className="ea-text"
              href={applications[state.application].home}
              target="_blank"
              rel="noreferrer"
            >
              {applications[state.application].name} <ArrowUpRight />
            </a>{" "}
            on Linux. Open <b>Start with my app.sh</b> from your download and sign in with your own
            AI provider. Switching apps keeps your lists.
          </p>
        )}
        {!local && (
          <a className="ea-text" href="/">
            Explore managed T3 Code hosting <ArrowUpRight />
          </a>
        )}
      </section>
      <details className="ea-sheet ea-pad">
        <summary>
          <Link2 />
          Connect more apps
        </summary>
        <p>
          In T3 Code or OpenCode, open Tools and add a remote MCP server. Use your own service or
          the optional Composio connection below. Approve each service in its own sign-in window.
        </p>
        <code>{mcp}</code>
        <button
          className="ea-text"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(mcp);
              setCopied("Link copied.");
            } catch {
              setCopied("Select the link above to copy it.");
            }
          }}
        >
          <Copy />
          Copy connection link
        </button>
        {copied && <p role="status">{copied}</p>}
        <p className="ea-small">
          If T3 Code asks for a return address, approve access and copy the final address from your
          browser into T3 Code, even if that page won’t load. Keep that link private. Composio holds
          credentials for the apps you connect through it. You can skip this and keep working
          locally.
        </p>
      </details>
    </>
  );
}
