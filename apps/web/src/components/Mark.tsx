export function TurbostartMark({ className = "h-5 w-5" }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`block shrink-0 ${className}`}
    >
      <rect x="1" y="1" width="22" height="22" rx="4" fill="currentColor" />
      <rect x="5" y="6" width="14" height="3" fill="var(--surface-canvas)" />
      <rect x="10.5" y="9" width="3" height="9" fill="var(--surface-canvas)" />
      <rect x="16" y="15" width="3" height="3" fill="#21b76b" />
    </svg>
  );
}
