import { addItems, key, type Assistant, type Proposal } from "@turbostart/core";
import { ArrowUp, Check, Circle, ListPlus, RotateCcw, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { call } from "./data.ts";

export function Ask({
  state,
  save,
  local,
  ai,
}: {
  state: Assistant;
  save: (next: Assistant) => Promise<boolean>;
  local: boolean;
  ai: boolean;
}) {
  const [draft, setDraft] = useState("");
  const [plan, setPlan] = useState<Proposal>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [last, setLast] = useState("");
  const tasks = state.tasks ?? [];
  async function apply(proposal: Proposal) {
    const items = addItems(state.items, proposal.groceries);
    const todo = [...new Set([...tasks, ...proposal.tasks])];
    if (
      todo.length > 100 ||
      proposal.groceries.some((name) => !items.some((i) => key(name) === key(i.name)))
    ) {
      setStatus("Your lists are full. Check off a task or remove a grocery item first.");
      return;
    }
    if (await save({ ...state, items, tasks: todo })) {
      setPlan(undefined);
      setDraft("");
      setStatus("Saved to your lists.");
    }
  }
  async function ask() {
    if (!draft.trim()) return;
    setStatus("");
    setBusy(true);
    setPlan(undefined);
    setLast("");
    try {
      if (!ai) {
        await apply({ reply: "", groceries: [], inbox: false, tasks: [draft.trim()] });
        return;
      }
      const { proposal }: { proposal?: Proposal } = await call("plan", "POST", {
        note: draft,
        model: state.model,
      });
      if (!proposal) {
        setStatus("I didn’t get a clear plan. Try a shorter note or add items directly.");
        return;
      }
      setPlan(proposal);
    } catch {
      setStatus("I couldn’t process that note. Your lists still work. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ea-ask">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <div className="ea-prompt">
          {ai ? <Sparkles /> : <ListPlus />}
          <input
            type="text"
            aria-label={ai ? "Ask your assistant" : "Add a task"}
            placeholder={ai ? "Buy milk, call the dentist…" : "Add a task…"}
            maxLength={ai ? 1200 : 80}
            value={draft}
            disabled={busy}
            onChange={(e) => {
              setDraft(e.target.value);
              setPlan(undefined);
              setStatus("");
            }}
          />
          <button disabled={!draft.trim() || busy} aria-label={ai ? "Suggest a plan" : "Save task"}>
            <ArrowUp />
          </button>
        </div>
        {ai && (draft || busy) && (
          <p className="ea-small">
            {busy
              ? "Working on your note…"
              : "Sending shares just this note with " +
                (local ? "your model." : "Cloudflare Workers AI.")}
          </p>
        )}
      </form>
      {plan && (
        <div className="ea-sheet ea-pad">
          <button
            className="ea-close"
            aria-label="Dismiss suggestion"
            onClick={() => setPlan(undefined)}
          >
            <X />
          </button>
          <p>{plan.reply}</p>
          {(["groceries", "tasks"] as const).map(
            (type) =>
              plan[type].length > 0 && (
                <div key={type}>
                  <h3>{type === "tasks" ? "To do" : "Groceries"}</h3>
                  <div className="ea-chips">
                    {plan[type].map((name, i) => (
                      <button
                        key={i}
                        onClick={() =>
                          setPlan({ ...plan, [type]: plan[type].filter((_, j) => i !== j) })
                        }
                      >
                        {name}
                        <X />
                      </button>
                    ))}
                  </div>
                </div>
              ),
          )}
          <div className="ea-actions">
            {(plan.tasks.length > 0 || plan.groceries.length > 0) && (
              <button className="ea-btn" onClick={() => apply(plan)}>
                <Check />
                Save to my lists
              </button>
            )}
            {plan.inbox && (
              <a className="ea-text" href="#inbox">
                Open inbox cleanup
              </a>
            )}
          </div>
        </div>
      )}
      {status && (
        <p role="status" className="ea-feedback">
          {status}
        </p>
      )}
      {(tasks.length > 0 || last) && (
        <div className="ea-sheet ea-items">
          <div className="ea-row">
            <h3>To do</h3>
            {last && (
              <button
                className="ea-text"
                onClick={async () => {
                  if (await save({ ...state, tasks: [...tasks, last] })) setLast("");
                }}
              >
                <RotateCcw />
                Undo
              </button>
            )}
          </div>
          {tasks.map((task) => (
            <div className="ea-row" key={task}>
              <button
                className="ea-item"
                onClick={async () => {
                  if (await save({ ...state, tasks: tasks.filter((x) => x !== task) })) {
                    setLast(task);
                    setStatus("");
                  }
                }}
              >
                <Circle />
                {task}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
