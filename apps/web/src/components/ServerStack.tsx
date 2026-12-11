export function ServerStack() {
  return (
    <svg
      viewBox="0 0 420 340"
      aria-hidden="true"
      className="server-stack pointer-events-none w-full select-none"
    >
      <defs>
        <pattern id="nodes" width="20" height="20" patternUnits="userSpaceOnUse">
          <circle cx="10" cy="10" r="1" fill="currentColor" />
        </pattern>
        <radialGradient id="falloff">
          <stop offset="40%" stopColor="white" />
          <stop offset="100%" stopColor="white" stopOpacity="0" />
        </radialGradient>
        <mask id="grid-mask">
          <rect width="420" height="340" fill="url(#falloff)" />
        </mask>
        <linearGradient id="lid" x2="1" y2="1">
          <stop stopColor="var(--lid-light)" />
          <stop offset="1" stopColor="var(--lid-dark)" />
        </linearGradient>
        <g id="rack" strokeLinejoin="round">
          <path d="m90 98 120-60 120 60-120 60z" fill="url(#lid)" />
          <path d="m90 98 120 60v32L90 130Z" fill="var(--rack-front)" />
          <path d="m330 98-120 60v32l120-60Z" fill="var(--rack-side)" />
          <path
            d="m90 98 120-60 120 60v32l-120 60-120-60ZM90 98l120 60 120-60m-120 60v32"
            fill="none"
            stroke="currentColor"
            opacity=".18"
          />
          <path d="m104 117 7 3.5v-6l-7-3.5Z" fill="var(--signal)" />
          <path d="m119 124.5 7 3.5v-6l-7-3.5Z" fill="currentColor" opacity=".23" />
          <path
            d="M0 0h46"
            transform="matrix(1 .5 0 1 148 136)"
            stroke="currentColor"
            strokeWidth="3"
            opacity=".4"
          />
          <path
            d="M0 0h72"
            transform="matrix(1 -.5 0 1 242 158)"
            stroke="currentColor"
            strokeWidth="12"
            strokeDasharray="2 4"
            opacity=".38"
          />
        </g>
      </defs>
      <g mask="url(#grid-mask)">
        <rect width="420" height="340" fill="url(#nodes)" opacity=".24" />
        <path
          d="m10 70 370 185M30 250 390 70M10 150l360 180M50 330l360-180"
          fill="none"
          stroke="currentColor"
          opacity=".16"
          strokeDasharray="3 4"
        />
      </g>
      <path d="m90 237 120 60 120-60-120-60Z" fill="currentColor" opacity=".06" />
      <path
        d="m30 210 120 60 60-30m120-64 60-30M90 146 50 126"
        fill="none"
        stroke="var(--signal)"
        opacity=".65"
      />
      <path d="M27 207h6v6h-6zm360-64h6v6h-6zM47 123h6v6h-6z" fill="var(--signal)" />
      {[96, 48, 0].map((offset) => (
        <use key={offset} href="#rack" y={offset} />
      ))}
      <g transform="matrix(1 .5 -1 .5 210 98)">
        <path d="M-34-28h68v14H7v42H-7v-42h-27Z" fill="currentColor" />
        <path d="M20 14h14v14H20Z" fill="var(--signal)" />
      </g>
    </svg>
  );
}
