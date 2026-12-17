import { useEffect, useState } from "react";
import { sharedKeys, type SharedKeyChange, type SharedKeyState } from "../api.ts";
import { PlusIcon } from "./Icons.tsx";
import { useMutation } from "./SettingsFeedback.tsx";

const providers = [
  ["Anthropic", "ANTHROPIC_API_KEY"],
  ["OpenAI", "OPENAI_API_KEY"],
  ["Google Gemini", "GEMINI_API_KEY"],
  ["OpenRouter", "OPENROUTER_API_KEY"],
  ["Mistral", "MISTRAL_API_KEY"],
  ["xAI", "XAI_API_KEY"],
  ["Other", "custom"],
] as const;

export function SharedKeys({ slug }: { slug: string }) {
  const [state, setState] = useState<SharedKeyState | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [remove, setRemove] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const { busy, run, notice, clear } = useMutation();
  useEffect(() => {
    let active = true;
    setFailed(false);
    void sharedKeys(slug)
      .then((info) => {
        if (active) setState(info);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [slug, retry]);
  function reset() {
    setEditing(null);
    setRemove(null);
    clear();
  }
  function submit(change: SharedKeyChange) {
    void run(async () => {
      const info = await sharedKeys(slug, change);
      setState(info);
      reset();
      if (!info.pending.length)
        return change.action === "remove"
          ? "Key removed. Revoke the old key at the provider, too."
          : "Keys saved.";
    });
  }
  const showingForm = editing !== null || remove !== null;
  return (
    <section className="shared-keys" aria-label="Shared API keys">
      <div className="team-rule">
        <div>
          <h4>Shared API keys</h4>
          <p>
            Share API keys as environment variables on all current and future private servers. Some
            providers still require their own sign-in.
          </p>
        </div>
        {state && !showingForm && (
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              clear();
              setEditing(providers.find(([, key]) => !state.names.includes(key))?.[1] ?? "custom");
            }}
          >
            <PlusIcon />
            Add key
          </button>
        )}
      </div>
      {failed && (
        <p role="alert">
          Couldn’t load keys.{" "}
          <button className="text-link" type="button" onClick={() => setRetry((n) => n + 1)}>
            Retry
          </button>
        </p>
      )}
      {state && (
        <>
          {!showingForm &&
            state.names.map((name) => (
              <div className="team-rule" key={name}>
                <code>{name}</code>
                <div className="team-buttons">
                  <button
                    type="button"
                    className="btn-ghost"
                    aria-label={"Rotate " + name}
                    onClick={() => {
                      clear();
                      setEditing(name);
                    }}
                  >
                    Rotate
                  </button>
                  <button
                    type="button"
                    className="btn-danger-ghost"
                    aria-label={"Remove " + name}
                    onClick={() => {
                      clear();
                      setRemove(name);
                    }}
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          {showingForm && (
            <form
              className="team-well mt-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (busy) return;
                if (remove) {
                  submit({ action: "remove", name: remove, version: state.version });
                  return;
                }
                const data = new FormData(e.currentTarget);
                const name = editing === "custom" ? String(data.get("name")).trim() : editing;
                if (!name) return;
                const value = String(data.get("value")).trim();
                e.currentTarget.querySelector<HTMLInputElement>("input[name=value]")!.value = "";
                submit({ action: "save", name, value, version: state.version });
              }}
            >
              {remove ? (
                <>
                  <h4>Remove {remove}?</h4>
                  <p>
                    Revoke the key at the provider to stop access from existing sessions, copies and
                    snapshots.
                  </p>
                </>
              ) : (
                editing && (
                  <>
                    {state.names.includes(editing) ? (
                      <h4>Rotate {editing}</h4>
                    ) : (
                      <label>
                        Provider
                        <select
                          className="field-input"
                          value={editing}
                          disabled={busy}
                          onChange={(e) => setEditing(e.target.value)}
                        >
                          {providers.flatMap(([provider, key]) =>
                            state.names.includes(key)
                              ? []
                              : [
                                  <option key={key} value={key}>
                                    {provider}
                                  </option>,
                                ],
                          )}
                        </select>
                      </label>
                    )}
                    {editing === "custom" && (
                      <label>
                        Environment variable
                        <input
                          className="field-input"
                          name="name"
                          placeholder="EXAMPLE_API_KEY"
                          pattern="[A-Z][A-Z0-9_]{0,47}_API_KEY"
                          required
                          autoComplete="off"
                          autoCorrect="off"
                          spellCheck={false}
                          disabled={busy}
                          onChange={(e) =>
                            e.target.setCustomValidity(
                              state.names.includes(e.target.value)
                                ? "This key is already shared. Choose Rotate instead."
                                : "",
                            )
                          }
                        />
                      </label>
                    )}
                    <label>
                      API key
                      <input
                        key={editing}
                        className="field-input"
                        type="password"
                        required
                        autoComplete="new-password"
                        spellCheck={false}
                        name="value"
                        maxLength={4096}
                        disabled={busy}
                      />
                    </label>
                    <p>
                      Anyone able to run commands on these servers can read and use this key. Use a
                      dedicated key with a spending limit. Revoke replaced keys at the provider.
                    </p>
                  </>
                )
              )}
              {state.total > 0 && (
                <p>
                  Syncing can wake sleeping servers and restarts T3 Code on {state.total}{" "}
                  {state.total === 1 ? "server" : "servers"}. Active work may be interrupted.
                </p>
              )}
              <div className="team-buttons">
                <button className={remove ? "btn-danger" : "btn-primary"} disabled={busy}>
                  {busy ? "Syncing…" : remove ? "Remove and sync" : "Save and sync"}
                </button>
                <button className="btn-ghost" type="button" disabled={busy} onClick={reset}>
                  Cancel
                </button>
              </div>
            </form>
          )}
          {!showingForm && state.pending.length > 0 ? (
            <div className="team-rule">
              <div>
                <h4>Sync incomplete</h4>
                <p>
                  Retry wakes and restarts T3 Code on {state.pending.join(", ")}. Revoke old keys at
                  the provider.
                </p>
              </div>
              <button
                className="btn-secondary"
                type="button"
                disabled={busy}
                onClick={() => submit({ action: "retry", version: state.version })}
              >
                {busy ? "Syncing…" : "Retry sync"}
              </button>
            </div>
          ) : (
            !showingForm &&
            state.names.length > 0 && (
              <p className="mt-3">
                {state.total === 0
                  ? "Ready for your first server."
                  : "Synced to " + state.total + (state.total === 1 ? " server." : " servers.")}
              </p>
            )
          )}
        </>
      )}
      {notice}
    </section>
  );
}
