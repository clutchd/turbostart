import * as Match from "effect/Match";

export type Provider = "Claude" | "Codex" | "Gemini";

export function ProviderMark({ name }: { readonly name: Provider }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      {Match.value(name).pipe(
        Match.when("Claude", () => (
          <path
            fill="#e47c54"
            d="m9.8 14-5.5 4.2-1.1-.9 4.6-5.2-6.9-1.3.2-1.8 7 1.1-4.8-5.3 1.4-1.2 5.5 5.3L8.6 1.5l1.8-.4 1.9 7.5L15 1.3l1.7.7-2.4 7.1L20.5 5l1 1.6-6.3 4.5 7.6-.5.1 2-7.5.2 6.6 3.7-1.1 1.7-6.3-3.9 3.7 6.6-1.7 1-3.8-6.8.4 7.9-2-.1-.1-7.2-2.9 6.5-1.6-.9z"
          />
        )),
        Match.when("Codex", () => (
          <g fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round">
            {Array.from({ length: 6 }, (_, i) => (
              <path
                key={i}
                transform={`rotate(${i * 60} 12 12)`}
                d="M8.6 13.96V7.9a5.4 5.4 0 0 1 10.1-2.6M8.6 13.96l3.4 1.96"
              />
            ))}
          </g>
        )),
        Match.when("Gemini", () => (
          <path fill="#6098ff" d="M12 0Q13 11 24 12 13 13 12 24 11 13 0 12 11 11 12 0" />
        )),
        Match.exhaustive,
      )}
    </svg>
  );
}
