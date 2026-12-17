import { AGENT_SCOPES, type AgentScope } from "@turbostart/core";
import { useEffect, useState } from "react";
import {
  type DashboardTeam,
  type AgentKey,
  issueAgentKey,
  listAgentKeys,
  revokeAgentKey,
} from "../api.ts";
import { PlusIcon, CopyIcon, CodeIcon } from "./Icons.tsx";
import { SettingsHeader, useMutation } from "./SettingsFeedback.tsx";

const permissions = {
  read: ["Read workspace", "List members, plans, permissions and servers."],
  provision: [
    "Create servers",
    "Request paid orders for your approval. Full-coverage invites can provision immediately.",
  ],
  operate: [
    "Operate servers",
    "Start, pause, restart, update and view health. Combine with membership access to reassign servers.",
  ],
  members: ["Manage membership", "Invite or remove members and rename the workspace."],
  delete: ["Delete servers", "Permanently remove servers and their data."],
} satisfies Record<AgentScope, [string, string]>;
const when = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

export function AgentKeys({ team }: { team: DashboardTeam }) {
  const [keys, setKeys] = useState<AgentKey[] | null>(null);
  const [failure, setFailure] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState("");
  const [revoking, setRevoking] = useState<string | null>(null);
  const { run, busy, notice, clear } = useMutation();
  useEffect(() => {
    let active = true;
    setFailure(false);
    void listAgentKeys(team.slug)
      .then((response) => {
        if (active) setKeys(response.keys);
      })
      .catch(() => {
        if (active) setFailure(true);
      });
    return () => {
      active = false;
    };
  }, [team.slug, refresh]);
  return (
    <>
      <SettingsHeader
        title="Agent keys"
        action={
          !open &&
          !token && (
            <button
              className="btn-primary"
              type="button"
              onClick={() => {
                clear();
                setOpen(true);
                setRevoking(null);
              }}
            >
              <PlusIcon />
              New key
            </button>
          )
        }
      >
        Connect the CLI or an MCP client to <code>{team.slug}</code>. Paid orders need your
        approval.
      </SettingsHeader>
      {open && (
        <form
          className="team-well"
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            void run(async () => {
              const { token } = await issueAgentKey(team.slug, {
                name: String(form.get("name")).trim(),
                days: Number(form.get("days")),
                scopes: AGENT_SCOPES.filter((s) => s === "read" || form.has(s)),
              });
              setToken(token);
              setOpen(false);
              setRefresh((n) => n + 1);
            });
          }}
        >
          <div className="team-fields">
            <label>
              Key name
              <input
                className="field-input"
                name="name"
                placeholder="Operations assistant"
                required
                maxLength={48}
              />
            </label>
            <label>
              Expires after
              <select className="field-input" defaultValue="30" name="days">
                {[1, 7, 30, 90].map((n) => (
                  <option key={n} value={n}>
                    {n} {n === 1 ? "day" : "days"}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <fieldset>
            <legend>Permissions</legend>
            {AGENT_SCOPES.map((scope) => (
              <label className="team-checkbox" key={scope}>
                <input
                  type="checkbox"
                  name={scope}
                  defaultChecked={scope === "read"}
                  disabled={scope === "read"}
                />
                <span>
                  <strong>{permissions[scope][0]}</strong>
                  <span>{permissions[scope][1]}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <div className="team-buttons">
            <button disabled={busy} className="btn-primary">
              Create key
            </button>
            <button
              type="button"
              disabled={busy}
              className="btn-ghost"
              onClick={() => {
                clear();
                setOpen(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {token && (
        <div className="team-well">
          <label>
            Copy this key now
            <input
              aria-label="New agent key"
              className="field-input font-mono"
              type="password"
              readOnly
              value={token}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
          <p>
            Save it as <code>TURBOSTART_TOKEN</code> in your secret manager. You won’t see it again.
          </p>
          <div className="team-buttons">
            <button
              className="btn-primary"
              type="button"
              onClick={() =>
                void run(async () => {
                  await navigator.clipboard.writeText(token);
                  return "Key copied.";
                })
              }
            >
              <CopyIcon />
              Copy key
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setToken("");
                clear();
              }}
            >
              Done
            </button>
          </div>
        </div>
      )}
      {notice}
      {failure ? (
        <p role="alert">
          Couldn’t load keys.{" "}
          <button type="button" className="text-link" onClick={() => setRefresh((n) => n + 1)}>
            Retry
          </button>
        </p>
      ) : !keys ? (
        <p>Loading keys…</p>
      ) : !keys.length && !open ? (
        <div className="team-gate">
          <CodeIcon className="size-6" />
          <h4>No active keys</h4>
          <p>
            Start with read access. Give each agent its own key so you can revoke access separately.
          </p>
        </div>
      ) : (
        keys.map((key) => (
          <div className="team-rule" key={key.id}>
            <div>
              <h4>
                {key.name} <code>…{key.suffix}</code>
              </h4>
              <p>{key.scopes.map((s) => permissions[s][0]).join(" · ")}</p>
              <p>
                Expires {when(key.expiresAt)} ·{" "}
                {key.lastUsedAt ? "Last used " + when(key.lastUsedAt) : "Never used"}
              </p>
            </div>
            {revoking === key.id ? (
              <div className="team-buttons">
                <button
                  type="button"
                  className="btn-danger"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await revokeAgentKey(team.slug, key.id);
                      setRevoking(null);
                      setKeys(keys.filter((k) => k.id !== key.id));
                      return "Access revoked.";
                    })
                  }
                >
                  Confirm revoke
                </button>
                <button type="button" className="btn-ghost" onClick={() => setRevoking(null)}>
                  Cancel
                </button>
              </div>
            ) : (
              <button
                className="btn-danger-ghost"
                disabled={!!token || open || busy}
                type="button"
                onClick={() => {
                  clear();
                  setRevoking(key.id);
                }}
              >
                Revoke
              </button>
            )}
          </div>
        ))
      )}
      <div className="team-foot">
        <CodeIcon />
        <span>Connect your tools</span>
        <a
          className="text-link"
          href="https://github.com/clutchd/turbostart/blob/main/packages/client/src/cli.ts"
          target="_blank"
          rel="noreferrer"
        >
          CLI
        </a>
        <a
          className="text-link"
          href="https://github.com/clutchd/turbostart/blob/main/packages/mcp/src/index.ts"
          target="_blank"
          rel="noreferrer"
        >
          MCP
        </a>
      </div>
    </>
  );
}
