import { useState, type ReactNode } from "react";
import { CheckIcon } from "./Icons.tsx";
export function SettingsHeader({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <header className="team-title">
      <div>
        <h2>{title}</h2>
        <p>{children}</p>
      </div>
      {action}
    </header>
  );
}

export function useMutation() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  async function run(task: () => Promise<string | void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      setMessage((await task()) ?? "");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t save your changes. Try again.");
    } finally {
      setBusy(false);
    }
  }
  const notice = error ? (
    <p role="alert" className="team-error">
      {error}
    </p>
  ) : message ? (
    <p role="status" className="team-success">
      <CheckIcon />
      {message}
    </p>
  ) : null;
  return {
    busy,
    run,
    notice,
    clear: () => {
      setError("");
      setMessage("");
    },
  };
}
