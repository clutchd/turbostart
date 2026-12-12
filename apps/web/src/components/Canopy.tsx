const ribs = Array.from({ length: 108 }, (_, i) => {
  const t = i / 107;
  const shine = Math.pow(Math.sin(t * Math.PI), 3);
  return (
    <path
      key={i}
      d={`M -40 ${5 + t * 760} C ${285 - t * 120} ${540 + t * 60} ${330 + t * 155} ${110 + t * 660} 835 ${690 + t * 115}`}
      strokeOpacity={0.13 + shine * 0.68}
      strokeWidth={0.75 + shine * 0.6}
    />
  );
});

export function Canopy() {
  return (
    <svg
      className="canopy"
      viewBox="0 0 1600 900"
      fill="none"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="metal" x1="0" y1="0" x2=".54" y2="1">
          <stop stopColor="currentColor" stopOpacity="0" />
          <stop offset=".24" stopColor="currentColor" stopOpacity=".15" />
          <stop offset=".39" stopColor="currentColor" stopOpacity=".58" />
          <stop offset=".49" stopColor="currentColor" stopOpacity=".08" />
          <stop offset=".62" stopColor="currentColor" stopOpacity=".5" />
          <stop offset=".75" stopColor="currentColor" stopOpacity=".12" />
          <stop offset=".98" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
        <g id="ribs" stroke="url(#metal)">
          {ribs}
        </g>
      </defs>
      <use href="#ribs" />
      <use href="#ribs" transform="translate(1600 0) scale(-1 1)" />
    </svg>
  );
}
