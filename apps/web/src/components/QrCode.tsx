import { useMemo } from "react";
import { encode } from "uqr";

interface QrCodeProps {
  readonly value: string;
  readonly size?: number;
}

export function QrCode({ value, size = 200 }: QrCodeProps) {
  const { modules, dimension } = useMemo(() => {
    const result = encode(value, { ecc: "M", border: 2 });
    return { modules: result.data, dimension: result.size };
  }, [value]);

  const pathData = useMemo(() => {
    const parts: string[] = [];
    for (let y = 0; y < dimension; y++) {
      const row = modules[y];
      if (!row) continue;
      for (let x = 0; x < dimension; x++) {
        if (row[x]) {
          parts.push(`M${x},${y}h1v1h-1z`);
        }
      }
    }
    return parts.join("");
  }, [modules, dimension]);

  return (
    <div
      className="inline-block rounded-[var(--r-control)] bg-white p-2.5"
      style={{
        outline: "1px solid rgb(0 0 0 / 0.1)",
        outlineOffset: "-1px",
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${dimension} ${dimension}`}
        shapeRendering="crispEdges"
        role="img"
        aria-label="T3 Code server pairing QR code"
        className="block"
      >
        <rect width={dimension} height={dimension} fill="#ffffff" />
        <path d={pathData} fill="#111111" />
      </svg>
    </div>
  );
}
