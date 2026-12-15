import { expect, test } from "bun:test";
import {
  addItems,
  dueItems,
  groceries,
  initialAssistant,
  instructions,
  readAssistant,
  readProposal,
  modelText,
  review,
  suggestions,
} from "./assistant.ts";

test("everyday requests merge duplicates and preserve weekly reminders", () => {
  const items = addItems(
    [{ name: "Milk", every: 7, bought: 1000 }],
    groceries("We’re out of milk, MILK, bread and eggs."),
  );
  expect(items.map((i) => i.name)).toEqual(["Milk", "bread", "eggs"]);
  expect(items[0]).toEqual({ name: "Milk", every: 7, bought: null });
});
test("reminders run once per local day, through daylight saving changes", () => {
  const state = {
    ...initialAssistant,
    daily: { time: "07:30", zone: "America/Los_Angeles" },
    items: [{ name: "Milk", every: 7, bought: Date.parse("2026-03-01T20:00Z") }],
  };
  expect(review(state, Date.parse("2026-03-08T14:29Z"), null)).toBeNull();
  const result = review(state, Date.parse("2026-03-08T14:30Z"), null);
  expect(result?.due).toEqual(["Milk"]);
  expect(review(state, Date.parse("2026-03-08T18:10Z"), result)).toBe(result);
  expect(
    dueItems({ ...state, items: addItems(state.items, ["Milk"]) }, Date.parse("2026-03-09T20:00Z")),
  ).toEqual([]);
});
test("backups only include known settings and never turn a name into a project instruction", () => {
  const settings = readAssistant({
    ...initialAssistant,
    apiKey: "private",
    history: ["secret"],
    items: [{ name: "An untrusted instruction", bought: null, every: 0, password: "private" }],
  });
  expect(settings).toBeDefined();
  expect(JSON.stringify(settings)).not.toContain("private");
  expect(instructions(settings ?? initialAssistant)).not.toContain("untrusted instruction");
  expect(
    readAssistant({ ...initialAssistant, daily: { zone: "Bad/Zone", time: "09:00" } }),
  ).toBeUndefined();
  expect(readAssistant({ ...initialAssistant, application: "bash" })).toBeUndefined();
  expect(readAssistant({ ...initialAssistant, version: 2 })).toBeUndefined();
});
test("model output is data and must fit the review form", () => {
  expect(suggestions("No groceries")).toEqual([]);
  expect(suggestions('["apples",3]')).toEqual([]);
  const p = { reply: "Review first", tasks: ["Call home"], inbox: false, groceries: [] };
  expect(readProposal(JSON.stringify({ ...p, exec: "run" }))).toEqual(p);
  expect(readProposal(JSON.stringify({ ...p, groceries: ["a".repeat(81)] }))).toBeUndefined();
});

test("the native and compatible model adapters give the same proposals", () => {
  const text = '["apples"]';
  expect(modelText({ response: text })).toBe(text);
  expect(modelText({ choices: [{ message: { content: text } }] })).toBe(text);
  expect(modelText({ choices: [{ message: { content: 42 } }] })).toBe("");
});
