import { addItems, dueItems, groceries, key, type Assistant, type Item } from "@turbostart/core";
import * as Match from "effect/Match";
import {
  Check,
  Circle,
  CircleCheck,
  Plus,
  Sparkles,
  X,
  RotateCcw,
  ShoppingBasket,
} from "lucide-react";
import { useState } from "react";
import { call } from "./data.ts";

type Props = {
  state: Assistant;
  ai: boolean;
  save: (state: Assistant) => Promise<boolean>;
  daily: () => void;
  local: boolean;
};
export function Groceries({ state, ai, save, daily, local }: Props) {
  const [note, setNote] = useState("");
  const [proposed, setProposed] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState<Item>();
  const { items } = state;
  const current = items.filter((i) => i.bought === null);
  const past = items
    .filter((i) => i.bought !== null)
    .sort((a, b) => (b.bought ?? 0) - (a.bought ?? 0));
  const due = dueItems(state, Date.now());
  function change(item: Item, next: Partial<Item>) {
    save({ ...state, items: items.map((i) => (i === item ? { ...item, ...next } : i)) });
    setStatus("");
  }
  async function add(names: readonly string[]) {
    if (!names.length) return setStatus("Enter an item or a few short names separated by commas.");
    const next = addItems(items, names);
    const count = next.filter((i) => i.bought === null).length - current.length;
    if (names.some((name) => !next.some((i) => key(i.name) === key(name))))
      return setStatus("The list holds 500 items. Remove an old item first.");
    if (count && !(await save({ ...state, items: next }))) return;
    setNote("");
    setProposed([]);
    setStatus(
      Match.value(count).pipe(
        Match.when(0, () => "Already on your list."),
        Match.when(1, () => "Added one item."),
        Match.orElse((n) => "Added " + n + " items."),
      ),
    );
  }
  async function extract() {
    setBusy(true);
    setStatus("");
    setProposed([]);
    try {
      const response: { items: string[] } = await call("suggest", "POST", {
        note,
        model: state.model,
      });
      setProposed(response.items);
      if (!response.items.length)
        setStatus("I couldn’t find any groceries. Try adding them directly.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Try adding the items directly.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h1>Grocery list</h1>
      <p className="ea-lead">Add a few things at once. Check them off as you shop.</p>
      <form
        className="ea-sheet ea-compose"
        onSubmit={(event) => {
          event.preventDefault();
          add(groceries(note));
        }}
      >
        <textarea
          value={note}
          maxLength={1200}
          rows={2}
          placeholder="We’re out of milk, eggs and bananas"
          aria-label="Groceries to add"
          onChange={(e) => {
            setNote(e.target.value);
            setProposed([]);
            setStatus("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
          disabled={busy}
        />
        <div className="ea-row">
          {ai ? (
            <button
              type="button"
              className="ea-text"
              disabled={!note.trim() || busy}
              onClick={extract}
            >
              <Sparkles />
              {busy ? "Reading…" : "Sort with AI"}
            </button>
          ) : (
            <span className="ea-small">Use commas or new lines</span>
          )}
          <button className="ea-btn" disabled={!note.trim() || busy || !!proposed.length}>
            <Plus />
            Add to list
          </button>
        </div>
        {ai && (
          <p className="ea-small">
            Only “Sort with AI” sends this note to{" "}
            {local ? "your chosen model" : "Cloudflare Workers AI"}. You review the result first.
          </p>
        )}
        {proposed.length > 0 && (
          <div className="ea-suggest">
            <h3>Look right?</h3>
            <div className="ea-chips">
              {proposed.map((name, i) => (
                <button
                  type="button"
                  key={i}
                  onClick={() => setProposed(proposed.filter((_, j) => i !== j))}
                >
                  {name}
                  <X />
                </button>
              ))}
            </div>
            <button type="button" className="ea-btn" onClick={() => add(proposed)}>
              Add {proposed.length} to list
            </button>
          </div>
        )}
      </form>
      {status && (
        <p role="status" className="ea-status">
          {status}
        </p>
      )}
      {due.length > 0 && (
        <section className="ea-suggest">
          <h3>Running low?</h3>
          <p>These are due based on how often you buy them.</p>
          <div className="ea-chips">
            {due.map((i) => (
              <button key={i.name} onClick={() => change(i, { bought: null })}>
                <Plus />
                {i.name}
              </button>
            ))}
          </div>
        </section>
      )}
      {removed && !items.some((i) => key(i.name) === key(removed.name)) && items.length < 500 && (
        <div className="ea-row ea-status">
          Removed {removed.name}
          <button
            className="ea-text"
            onClick={() => {
              save({ ...state, items: [...items, removed] });
              setRemoved(undefined);
            }}
          >
            <RotateCcw />
            Undo
          </button>
        </div>
      )}
      {!items.length && (
        <section className="ea-empty">
          <div className="ea-icon">
            <ShoppingBasket />
          </div>
          <h2>What’s running low?</h2>
          <div className="ea-chips">
            {["Milk", "Eggs", "Apples", "Bread", "Coffee"].map((name) => (
              <button key={name} onClick={() => add([name])}>
                <Plus />
                {name}
              </button>
            ))}
          </div>
        </section>
      )}
      {[current, past].map(
        (group, index) =>
          group.length > 0 && (
            <section className="ea-group" key={index}>
              <h2>
                {index ? "Bought" : "To buy"} <small>{group.length}</small>
              </h2>
              {index === 1 && (
                <p>
                  Choose how often to check a staple.{" "}
                  <button type="button" onClick={daily} className="ea-text">
                    Daily check
                  </button>
                </p>
              )}
              <div className="ea-sheet ea-items">
                {group.map((item) => (
                  <div className="ea-row" key={item.name}>
                    <button
                      className="ea-item"
                      role="checkbox"
                      aria-checked={item.bought !== null}
                      onClick={() =>
                        change(item, { bought: item.bought === null ? Date.now() : null })
                      }
                    >
                      {item.bought === null ? <Circle /> : <CircleCheck />}
                      <span>{item.name}</span>
                    </button>
                    {index === 1 && (
                      <select
                        value={item.every}
                        aria-label={"Remind me about " + item.name}
                        onChange={(e) => change(item, { every: Number(e.target.value) })}
                      >
                        {[0, 1, 3, 7, 14, 30].map((d) => (
                          <option key={d} value={d}>
                            {Match.value(d).pipe(
                              Match.when(0, () => "No repeat"),
                              Match.when(1, () => "Daily"),
                              Match.when(7, () => "Weekly"),
                              Match.orElse((days) => "Every " + days + " days"),
                            )}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      className="ea-close"
                      aria-label={"Remove " + item.name}
                      onClick={() => {
                        save({ ...state, items: items.filter((i) => i !== item) });
                        setRemoved(item);
                        setStatus("");
                      }}
                    >
                      <X />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ),
      )}
      {items.length > 0 && current.length === 0 && (
        <p className="ea-status">
          <Check /> All caught up.
        </p>
      )}
    </>
  );
}
