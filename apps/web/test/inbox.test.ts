import { expect, test } from "bun:test";
import { scanMail } from "../src/assistant/inbox.ts";

test("folded headers, mixed archives and large bodies stay local and count only subscriptions", async () => {
  const raw = [
    "From alice Wed Jan 1 00:00:00 2025",
    "From: Alice <alice@example.test>",
    "",
    "List-Unsubscribe: <https://evil.test/>",
    "X".repeat(200000),
    "From promo Wed Jan 1 00:00:00 2025",
    'From: "Good Deals"',
    " <Deals@example.test>",
    "List-Unsubscribe: <https://private.test/unsubscribe>",
    "",
    "message body",
  ].join("\r\n");
  const eml = "From: deals@example.test\nList-Unsubscribe: <mailto:remove@example.test>\n\nsecret";
  const result = await scanMail(
    [new Blob([raw]), new Blob([eml])],
    () => {},
    new AbortController().signal,
  );
  expect(result).toEqual({
    messages: 3,
    senders: [{ address: "deals@example.test", name: "Good Deals", count: 2 }],
  });
});
