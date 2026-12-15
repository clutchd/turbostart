import {
  review,
  dueItems,
  initialAssistant,
  readAssistant,
  type Assistant,
} from "@turbostart/core";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Clock3,
  ChevronRight,
  Settings2,
  Sun,
  Sunset,
  MoonStar,
  Copy,
  Check,
  LockKeyhole,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BrandMark } from "../components/Mark.tsx";
import { Bag, Letters } from "./Art.tsx";
import { Ask } from "./Ask.tsx";
import { call, connect, device, type Host } from "./data.ts";
import { Groceries } from "./Groceries.tsx";
import { Inbox } from "./Inbox.tsx";
import { Daily, Setup } from "./Setup.tsx";
import "./everyday.css";

const storage = "turbostart.assistant.v1";
const screens = ["home", "groceries", "inbox", "setup", "daily"] as const;
type Page = (typeof screens)[number];
function current() {
  return screens.find((s) => s === location.hash.slice(1)) ?? "home";
}
function stored(id = storage, fallback = initialAssistant) {
  try {
    return readAssistant(JSON.parse(localStorage.getItem(id) ?? "null")) ?? fallback;
  } catch {
    return fallback;
  }
}
function friendlyTime(value: string) {
  const d = new Date("2001-01-01T" + value);
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
function Home({
  state,
  host,
  save,
  ai,
}: {
  state: Assistant;
  host: Host;
  ai: boolean;
  save: (next: Assistant) => Promise<boolean>;
}) {
  const hour = new Date().getHours();
  const Icon = hour < 6 || hour >= 18 ? MoonStar : hour < 12 ? Sun : Sunset;
  const count = state.items.filter((i) => i.bought === null).length;
  const due = dueItems(state, Date.now());
  return (
    <>
      <div className="ea-welcome">
        <div className="ea-greeting">
          <Icon /> Good {hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening"}
        </div>
        <h1>What can I take off your plate?</h1>
      </div>
      <Ask state={state} local={host.kind === "local"} ai={ai} save={save} />
      <div className="ea-cards">
        <a className="ea-card ea-grocery" href="#groceries">
          <Bag />
          <div>
            <h2>Grocery list</h2>
            <p>
              {due.length
                ? due.length + " to check for a refill."
                : count
                  ? count + " " + (count === 1 ? "item" : "items") + " to pick up."
                  : "Keep track of what’s running low."}
            </p>
          </div>
          <span className="ea-arrow">
            <ArrowRight />
          </span>
        </a>
        <a className="ea-card ea-mail" href="#inbox">
          <Letters />
          <div>
            <h2>Inbox cleanup</h2>
            <p>Find newsletters you can drop.</p>
          </div>
          <span className="ea-arrow">
            <ArrowRight />
          </span>
        </a>
      </div>
      <a href="#daily" className="ea-strip">
        <span className="ea-icon lilac">
          <Clock3 />
        </span>
        <div>
          <h3>Daily check{state.daily && " · " + friendlyTime(state.daily.time)}</h3>
          <p>
            {state.daily
              ? host.report
                ? "Last check " +
                  host.report.date +
                  " · " +
                  host.report.count +
                  " to buy · " +
                  host.report.due.length +
                  " due · " +
                  host.report.tasks +
                  " tasks"
                : "I’ll check your list and leave a summary here."
              : "Get a heads-up here when it’s time to restock."}
          </p>
        </div>
        <span className="ea-text">
          {state.daily ? "Manage" : "Set a time"}
          <ChevronRight />
        </span>
      </a>
    </>
  );
}
export default function Everyday({
  portable = false,
  snapshot,
}: {
  portable?: boolean;
  snapshot?: { state: Assistant; key: string };
}) {
  const [page, setPage] = useState<Page>(current);
  const [state, setState] = useState(() =>
    snapshot ? stored(snapshot.key, snapshot.state) : portable ? initialAssistant : stored(),
  );
  const [host, setHost] = useState<Host>(
    snapshot
      ? { ...device, kind: "local", offline: true, report: review(state, Date.now(), null) }
      : device,
  );
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [ready, setReady] = useState(!!snapshot);
  const [copied, setCopied] = useState(false);
  const top = useRef<HTMLElement>(null);
  useEffect(() => {
    function opened() {
      setPage(current());
      setCopied(false);
      window.scrollTo(0, 0);
      top.current?.focus({ preventScroll: true });
    }
    window.addEventListener("hashchange", opened);
    return () => window.removeEventListener("hashchange", opened);
  }, []);
  useEffect(() => {
    document.title =
      "Turbostart · " +
      {
        home: "My assistant",
        groceries: "Grocery list",
        inbox: "Inbox cleanup",
        setup: "My setup",
        daily: "Daily check",
      }[page];
  }, [page]);
  useEffect(() => {
    if (snapshot) return;
    let active = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    connect(controller.signal)
      .then((data) => {
        if (!active) return;
        setHost(data);
        if (data.state) setState(data.state);
      })
      .catch(() => {
        if (active && (portable || location.hostname === "canary.turbostart.dev"))
          setError(
            portable
              ? "Your local server is unavailable. Restart Start.sh and reload."
              : "Canary couldn’t connect. Only this browser’s list is available. Reload to reconnect.",
          );
      })
      .finally(() => {
        clearTimeout(timer);
        if (active) setReady(true);
      });
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [portable, snapshot]);
  useEffect(() => {
    if (!ready || !state.daily || pending) return;
    if (snapshot) {
      const timer = setInterval(
        () => setHost((h) => ({ ...h, report: review(state, Date.now(), h.report) })),
        60000,
      );
      return () => clearInterval(timer);
    }
    let active = true;
    const refresh = () => {
      if (!document.hidden)
        void connect()
          .then((data) => {
            if (active && data.revision === host.revision) setHost(data);
            else if (active) setError("Your list has changed elsewhere. Reload before editing.");
          })
          .catch(() => {
            if (active) setError("Couldn’t refresh your daily check. Try reloading.");
          });
    };
    const timer = setInterval(refresh, 60000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [host.revision, pending, ready, state, snapshot]);
  async function save(next: Assistant) {
    if (pending || !ready) return false;
    if (!readAssistant(next)) {
      setError("Check for very long entries or unusual characters.");
      return false;
    }
    setError("");
    const remote = portable || next.daily || host.revision;
    try {
      if (snapshot) {
        localStorage.setItem(snapshot.key, JSON.stringify(next));
        setHost({ ...host, report: review(next, Date.now(), host.report) });
      } else if (remote) {
        setPending(true);
        const remove = !portable && !next.daily;
        const { revision } = await call("state", remove ? "DELETE" : "PUT", {
          revision: host.revision,
          state: next,
        });
        setHost({
          ...host,
          state: remove ? null : next,
          revision,
          report: remove ? null : host.report,
        });
      }
      setState(next);
      if (!portable) {
        if (next.daily) localStorage.removeItem(storage);
        else localStorage.setItem(storage, JSON.stringify(next));
      }
      return true;
    } catch (e) {
      setError(e instanceof Error ? "Couldn’t save. " + e.message : "Couldn’t save. Please retry.");
      return false;
    } finally {
      setPending(false);
    }
  }
  const ai = host.ai && state.model !== "off";
  const home = () => {
    location.hash = "home";
  };
  const share = async () => {
    try {
      await navigator.clipboard.writeText(location.origin + location.pathname + "#" + page);
      setCopied(true);
    } catch {
      setError("Copy this page’s address to share a blank setup.");
    }
  };
  return (
    <div className="everyday">
      <header className="ea-header">
        <div>
          <a className="ea-brand" href="#home">
            <BrandMark className="ea-logo" />
            turbostart <span>{snapshot ? "Offline" : portable ? "Local" : "Canary"}</span>
          </a>
          <div className="ea-nav">
            <a
              href="#setup"
              className="ea-settings"
              aria-current={page === "setup" ? "page" : undefined}
            >
              <Settings2 />
              My setup
            </a>
            {!portable && (
              <a href="/dashboard" className="ea-servers">
                Servers <ArrowUpRight />
              </a>
            )}
          </div>
        </div>
      </header>
      <main ref={top} tabIndex={-1} className={page === "home" ? "ea-home" : "ea-tool"}>
        {page !== "home" && (
          <div className="ea-row ea-trail">
            <a href="#home">
              <ArrowLeft />
              Home
            </a>
            {!portable && (page === "inbox" || page === "groceries") && (
              <button className="ea-text" onClick={share}>
                {copied ? (
                  <>
                    <Check />
                    Link copied
                  </>
                ) : (
                  <>
                    <Copy />
                    Share a blank setup
                  </>
                )}
              </button>
            )}
          </div>
        )}
        {error && (
          <p className="ea-error" role="alert">
            {error}
          </p>
        )}
        {pending && (
          <p role="status" className="ea-saving">
            Saving…
          </p>
        )}
        <div inert={pending || !ready} aria-busy={!ready || pending}>
          {page === "home" && <Home host={host} state={state} save={save} ai={ai} />}
          {page === "groceries" && (
            <Groceries
              state={state}
              ai={ai}
              save={save}
              daily={() => {
                location.hash = "daily";
              }}
              local={portable}
            />
          )}
          {page === "inbox" && <Inbox client={host.googleClient} />}
          {page === "setup" && <Setup state={state} host={host} save={save} home={home} />}
          {page === "daily" && <Daily state={state} host={host} save={save} home={home} />}
        </div>
        <footer className="ea-foot">
          <LockKeyhole />
          {snapshot
            ? "Saved in this browser"
            : portable
              ? "Saved on your computer"
              : state.daily
                ? "Lists synced with Canary"
                : "Lists saved in this browser"}
          <span>·</span>
          <a href="#setup">My data</a>
        </footer>
      </main>
    </div>
  );
}
