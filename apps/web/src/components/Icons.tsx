interface IconProps {
  readonly className?: string;
}

const baseProps = {
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true as const,
};

function cx(className: string): string {
  return `block shrink-0 ${className}`;
}

export function PlusIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  );
}

export function CopyIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" />
      <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
    </svg>
  );
}

export function CheckIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="m3.5 8.25 3 3 6-6.5" />
    </svg>
  );
}

export function ArrowUpRightIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M5 11 11 5M6 5h5v5" />
    </svg>
  );
}

export function QrIcon({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <rect x="2.5" y="2.5" width="4" height="4" rx="0.75" />
      <rect x="9.5" y="2.5" width="4" height="4" rx="0.75" />
      <rect x="2.5" y="9.5" width="4" height="4" rx="0.75" />
      <path d="M9.5 9.5v4M13.5 9.5v1.5M11.5 13.5h2M11.5 11.5h2" />
    </svg>
  );
}

export function SendIcon({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M13.5 2.5 7.25 8.75" />
      <path d="M13.5 2.5 9.25 13.5l-2-4.75-4.75-2 11-4.25Z" />
    </svg>
  );
}

export function DotsIcon({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className={cx(className)}>
      <circle cx="3.5" cy="8" r="1.25" />
      <circle cx="8" cy="8" r="1.25" />
      <circle cx="12.5" cy="8" r="1.25" />
    </svg>
  );
}

export function ActivityIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M2 8.5h2.5l1.75-4.25 3 7.5 1.75-3.25H14" />
    </svg>
  );
}

export function PauseIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M5.75 3.75v8.5M10.25 3.75v8.5" />
    </svg>
  );
}

export function PlayIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M5 3.5 12.25 8 5 12.5v-9Z" />
    </svg>
  );
}

export function RefreshIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M13 8a5 5 0 1 1-1.35-3.42" />
      <path d="M13 3.25v2.5h-2.5" />
    </svg>
  );
}

export function DownloadIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M8 2.75v7.5M5 7.5 8 10.5l3-3M3 12.75h10" />
    </svg>
  );
}

export function RewindIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M3.25 7.75a4.75 4.75 0 1 0 1.4-3.35L3 6" />
      <path d="M3 3.25V6h2.75" />
    </svg>
  );
}

export function HeartPulseIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="m5.75 8.25 1.5 1.5 3-3.25" />
    </svg>
  );
}

export function TrashIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M3 4.5h10M6 4.5V3.25A.75.75 0 0 1 6.75 2.5h2.5a.75.75 0 0 1 .75.75V4.5M4.5 4.5l.6 8.1a1.25 1.25 0 0 0 1.25 1.15h3.3a1.25 1.25 0 0 0 1.25-1.15l.6-8.1" />
    </svg>
  );
}

export function CloseIcon({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="m4 4 8 8M12 4l-8 8" />
    </svg>
  );
}

export function CreditCardIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <rect x="2" y="3.75" width="12" height="8.5" rx="1.5" />
      <path d="M2 6.75h12" />
    </svg>
  );
}

export function LogOutIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M6.25 13H3.75A1.25 1.25 0 0 1 2.5 11.75v-7.5A1.25 1.25 0 0 1 3.75 3h2.5M10 10.75 13 8l-3-2.75M13 8H6" />
    </svg>
  );
}

export function ServerIcon({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <rect x="2.5" y="2.75" width="11" height="4.25" rx="1.25" />
      <rect x="2.5" y="9" width="11" height="4.25" rx="1.25" />
      <path d="M5 4.88h.01M5 11.12h.01" />
    </svg>
  );
}

export function UsersIcon({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <circle cx="6" cy="5.5" r="2.25" />
      <path d="M2.25 12.75a3.75 3.75 0 0 1 7.5 0" />
      <path d="M10.25 3.75a2 2 0 0 1 0 3.75M13.75 12.75a3.25 3.25 0 0 0-2.5-3.15" />
    </svg>
  );
}

export function ChevronDownIcon({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="m4.25 6.25 3.75 3.5 3.75-3.5" />
    </svg>
  );
}

export function ArrowRightIcon({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M2.5 8h11M9 3.5l4.5 4.5L9 12.5" />
    </svg>
  );
}

export function GlobeIcon({ className = "size-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <circle cx="8" cy="8" r="6.25" />
      <ellipse cx="8" cy="8" rx="2.8" ry="6.25" />
      <path d="M2 8h12" />
    </svg>
  );
}

export function WindowIcon({ className = "size-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <path d="M2 6h12M6 6v7" />
    </svg>
  );
}

export function PhoneIcon({ className = "size-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <rect x="4" y="1.5" width="8" height="13" rx="2" />
      <path d="M7.5 12.25h1" />
    </svg>
  );
}

export function ShieldIcon({ className = "size-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M8 1.5 13.5 4v3c0 4-3 6.4-5.5 7.5C5.5 13.4 2.5 11 2.5 7V4Z" />
      <path d="m5.65 7.8 1.6 1.6 3.1-3.1" />
    </svg>
  );
}

export function BoltIcon({ className = "size-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="m9 1-6.5 8H7l-.4 6 6.9-8H9Z" />
    </svg>
  );
}

export function CodeIcon({ className = "size-4" }: IconProps) {
  return (
    <svg {...baseProps} className={cx(className)}>
      <path d="M4.2 4.6 1 8l3.2 3.4m7.6-6.8L15 8l-3.2 3.4M9.7 2 6.3 14" />
    </svg>
  );
}
