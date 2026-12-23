import { expect, test } from "bun:test";
import { sprites2NameForSession } from "@turbostart/core";
import { bloodCommerce } from "./commerce.ts";

test("the shipped Blood module uses Canary callback URLs and retry-stable Sprite names", async () => {
  const bytes = await Bun.file(
    new URL("../../../blood/commerce/commerce.wasm", import.meta.url),
  ).arrayBuffer();
  const commerce = bloodCommerce(await WebAssembly.compile(bytes));
  const order = {
    id: "a0b1c2d3-09ab",
    org: "testing",
    tier: "standard",
    price: "price_test",
    quantity: 2,
    handle: "longserverhandle",
    customer: "",
    subscription: "",
  } as const;
  const form = commerce.checkout({ ...order, home: true, email: "a+b@example.invalid", now: 2000 });
  expect(form.get("customer_email")).toBe("a+b@example.invalid");
  expect(form.get("line_items[0][quantity]")).toBe("2");
  expect(form.get("success_url")).toBe(
    "https://canary.turbostart.dev/dashboard?checkout=success&session_id={CHECKOUT_SESSION_ID}",
  );
  expect(commerce.fork({ ...order, checkpoint: "v1" }).name).toBe(
    sprites2NameForSession(order.handle, order.id, true),
  );
  expect(commerce.verify({ ...order, session: "cs_test_declined", paid: { status: "open" } })).toBe(
    false,
  );
});
