import type { MachineTier } from "@turbostart/core";
import * as Schema from "effect/Schema";

interface Reservation {
  id: string;
  org: string;
  tier: MachineTier;
  price: string;
  quantity: number;
  customer: string;
  subscription: string;
}

interface CommerceExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors(): void;
  blood_alloc(size: number, alignment: number): number;
  turbostart_commerce(ptr: number, size: number, out: number, capacity: number): bigint;
}

const forkSpec = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.NonEmptyString,
      labels: Schema.Array(Schema.String),
      checkpoint: Schema.NonEmptyString,
      publicUrl: Schema.Literal(true),
    }),
  ),
);

export function bloodCommerce(wasm: WebAssembly.Module) {
  const call = (request: Record<string, string | number | boolean>) => {
    // Each invocation has a private arena. Never pass Stripe or Sprites credentials into it.
    // SAFETY: The bundled module implements the exports in blood/commerce/entry.blood and Blood’s Wasm runtime.
    const instance = new WebAssembly.Instance(wasm, {}).exports as CommerceExports;
    instance.__wasm_call_ctors();
    const bytes = new TextEncoder().encode(JSON.stringify(request));
    const capacity = 16384;
    const source = instance.blood_alloc(bytes.length, 16) >>> 0;
    const dest = instance.blood_alloc(capacity, 16) >>> 0;
    new Uint8Array(instance.memory.buffer).set(bytes, source);
    const length = Number(instance.turbostart_commerce(source, bytes.length, dest, capacity));
    if (length <= 0 || length > capacity) throw new Error("Blood rejected the provider request.");
    return new TextDecoder().decode(new Uint8Array(instance.memory.buffer, dest, length));
  };
  return {
    runtime: () => call({ action: "health" }),
    checkout: (args: Reservation & { handle: string; home: boolean; email: string; now: number }) =>
      new URLSearchParams(call({ ...args, action: "checkout" })),
    verify: (args: Reservation & { session: string; paid: unknown }) =>
      call({ ...args, action: "verify", paid: JSON.stringify(args.paid) }) === "accept",
    portal: (customer: string, portal: string) =>
      new URLSearchParams(call({ action: "portal", customer, portal })),
    fork: (args: {
      id: string;
      handle: string;
      org: string;
      tier: MachineTier;
      checkpoint: string;
    }) => forkSpec(call({ ...args, action: "fork" })),
  };
}

export type BloodCommerce = ReturnType<typeof bloodCommerce>;
