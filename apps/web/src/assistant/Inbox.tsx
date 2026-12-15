import {
  ArrowUpRight,
  Check,
  FileUp,
  Inbox as Mail,
  ListFilter,
  LockKeyhole,
  RotateCcw,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { loadGoogle, scanGmail, scanMail, sample, type Scan, type Sender } from "./inbox.ts";

export function Inbox({ client }: { client?: string }) {
  const file = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [result, setResult] = useState<Scan>();
  const [review, setReview] = useState<Sender>();
  const [done, setDone] = useState<readonly Sender[]>([]);
  const [limit, setLimit] = useState(20);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<number>();
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => (client ? loadGoogle() : undefined), [client]);
  function reset() {
    setReview(undefined);
    setDone([]);
    setLimit(20);
    setError("");
    setResult(undefined);
  }
  async function scan(files?: File[]) {
    reset();
    setProgress(0);
    const task = new AbortController();
    controller.current = task;
    try {
      const scanned = files
        ? await scanMail(files, setProgress, task.signal)
        : await scanGmail(client ?? "", setProgress, task.signal);
      if (!task.signal.aborted) {
        if (!scanned.messages && files)
          setError("No mail headers found. Choose a .mbox or .eml file.");
        else setResult(scanned);
      }
    } catch (e) {
      if (!task.signal.aborted)
        setError(e instanceof Error ? e.message : "Couldn’t read your mail.");
    } finally {
      setProgress(undefined);
    }
  }
  const example = result === sample;
  const visible = result?.senders.filter((s) => !done.includes(s)) ?? [];
  function mark(sender: Sender) {
    setDone([...done, sender]);
    setReview(undefined);
  }
  return (
    <>
      <h1>Inbox cleanup</h1>
      {!result && (
        <>
          <p className="ea-lead">
            Find the mailing lists filling up your inbox. You decide which ones to leave.
          </p>
          {progress !== undefined ? (
            <section className="ea-sheet ea-pad">
              <div className="ea-row">
                <h2>Counting senders… {progress}%</h2>
                <button className="ea-text" onClick={() => controller.current?.abort()}>
                  Cancel
                </button>
              </div>
              <progress max={100} value={progress} />
            </section>
          ) : (
            <>
              <section className="ea-sheet ea-pad">
                <div className="ea-icon lilac">
                  <Mail />
                </div>
                <h2>Use Gmail</h2>
                {client ? (
                  <>
                    <p>
                      Review up to 100 recent promotions. Google shares read-only message details.
                      We request sender and unsubscribe headers only.
                    </p>
                    <button className="ea-btn" onClick={() => scan()}>
                      Connect Gmail <ArrowUpRight />
                    </button>
                  </>
                ) : (
                  <>
                    <p>
                      In Gmail, open <b>More → Manage subscriptions</b> to see your most frequent
                      senders. Choose Unsubscribe next to any you want to leave.
                    </p>
                    <a
                      className="ea-btn"
                      href="https://mail.google.com/mail/"
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open Gmail <ArrowUpRight />
                    </a>
                  </>
                )}
              </section>
              <section className="ea-sheet ea-pad">
                <div className="ea-icon">
                  <FileUp />
                </div>
                <h2>Check a saved mailbox</h2>
                <p>
                  Choose a mailbox export (.mbox) or saved emails (.eml). We’ll count subscriptions
                  on this device, even in a big inbox.
                </p>
                <input
                  hidden
                  type="file"
                  ref={file}
                  accept=".mbox,.eml"
                  multiple
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = "";
                    if (files.length) void scan(files);
                  }}
                />
                <div className="ea-actions">
                  <button className="ea-btn secondary" onClick={() => file.current?.click()}>
                    Choose files
                  </button>
                  <button
                    className="ea-text"
                    onClick={() => {
                      reset();
                      setResult(sample);
                    }}
                  >
                    Try a sample inbox
                  </button>
                </div>
              </section>
              <p className="ea-note">
                <LockKeyhole />
                Email stays in this tab. No messages are sent to AI, deleted or changed.
              </p>
              {error && (
                <p className="ea-error" role="alert">
                  {error}
                </p>
              )}
            </>
          )}
        </>
      )}
      {result && (
        <>
          <div className="ea-row ea-scan">
            <p className="ea-lead">
              {example ? "Sample inbox · " : ""}
              {result.messages.toLocaleString()} messages · {result.senders.length.toLocaleString()}{" "}
              subscription senders
            </p>
            <button className="ea-text" onClick={reset}>
              Close
            </button>
          </div>
          {review ? (
            <section className="ea-sheet ea-pad">
              <button
                aria-label="Close sender"
                className="ea-close"
                style={{ float: "right" }}
                onClick={() => setReview(undefined)}
              >
                <X />
              </button>
              <div className="ea-icon lilac">
                <Mail />
              </div>
              <h2>{review.name}</h2>
              <p>
                {review.address} · {review.count.toLocaleString()} messages
              </p>
              {example ? (
                <p>This example shows where you’d review a real sender. Nothing will be sent.</p>
              ) : (
                <>
                  <p>
                    Open a message from this sender and choose <b>Unsubscribe</b> beside their name.
                    Confirm there, then mark it reviewed here.
                  </p>
                  <a
                    className="ea-btn"
                    href={
                      "https://mail.google.com/mail/#search/" +
                      encodeURIComponent("from:" + review.address)
                    }
                    rel="noreferrer"
                    target="_blank"
                  >
                    Find in Gmail <ArrowUpRight />
                  </a>
                  <p className="ea-small">
                    Using another mail app? Search there for the address above.
                  </p>
                </>
              )}
              <button className="ea-text" onClick={() => mark(review)}>
                <Check /> Mark reviewed
              </button>
            </section>
          ) : (
            <section className="ea-sheet ea-items">
              <div className="ea-row">
                <h3>
                  <ListFilter />
                  Most frequent first
                </h3>
                <span className="ea-small">{visible.length.toLocaleString()} left</span>
              </div>
              {visible.slice(0, limit).map((sender) => (
                <div key={sender.address} className="ea-row ea-sender">
                  <div>
                    <b>{sender.name}</b>
                    <span className="ea-small">
                      {sender.count.toLocaleString()} {sender.count === 1 ? "message" : "messages"}
                    </span>
                  </div>
                  <button className="ea-text" onClick={() => mark(sender)}>
                    Keep
                  </button>
                  <button className="ea-btn secondary" onClick={() => setReview(sender)}>
                    Review
                  </button>
                </div>
              ))}
              {visible.length > limit && (
                <button className="ea-text" onClick={() => setLimit(limit + 20)}>
                  Show more
                </button>
              )}
              {!visible.length && (
                <p className="ea-status">
                  {done.length
                    ? "All senders reviewed."
                    : "No subscription headers found in these messages."}
                </p>
              )}
            </section>
          )}
          {done.length > 0 && (
            <button
              className="ea-text"
              onClick={() => {
                setDone(done.slice(0, -1));
                setReview(undefined);
              }}
            >
              <RotateCcw />
              Undo last review
            </button>
          )}
          <p className="ea-note">
            <LockKeyhole />
            Leaving this screen clears the results. Review choices never change your inbox.
          </p>
        </>
      )}
    </>
  );
}
