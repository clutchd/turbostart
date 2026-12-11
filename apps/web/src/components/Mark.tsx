export function TurbostartMark({ className = "h-5 w-5" }: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <rect x="1" y="1" width="22" height="22" rx="3" stroke="currentColor" strokeWidth="1.5" />
      <rect x="5" y="6" width="14" height="3" fill="currentColor" />
      <rect x="10.5" y="9" width="3" height="9" fill="currentColor" />
      <rect x="16" y="15" width="3" height="3" fill="var(--signal)" />
    </svg>
  );
}
