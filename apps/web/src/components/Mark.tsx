export function BrandMark({ className = "size-6" }: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 32 32" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M5 4h26l-3.5 7H1.5zM11 13h8l-7.5 15h-8zM21 13h5.5l-2.75 5.5h-5.5z" />
    </svg>
  );
}
