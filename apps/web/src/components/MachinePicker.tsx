import {
  MACHINE_TIERS,
  MACHINE_TIER_SPECS,
  type MachineTier,
  monthlyPriceUsd,
} from "@turbostart/core";
import { ChevronDownIcon } from "./Icons.tsx";

export function MachinePicker({
  tier,
  onChange,
  disabled,
}: {
  readonly tier: MachineTier;
  readonly onChange: (tier: MachineTier) => void;
  readonly disabled: boolean;
}) {
  const spec = MACHINE_TIER_SPECS[tier];
  return (
    <label className="machine-picker">
      <span aria-hidden="true">
        <strong>
          {spec.label}
          <ChevronDownIcon />
        </strong>
        <small>
          {spec.maxCpus} vCPUs · {spec.maxRamGb} GB RAM
        </small>
      </span>
      <span aria-live="polite">${monthlyPriceUsd(tier)} / month</span>
      <select
        aria-label="Server size and monthly price per server"
        value={tier}
        disabled={disabled}
        onChange={(event) => {
          const next = MACHINE_TIERS[event.currentTarget.selectedIndex];
          if (next) onChange(next);
        }}
      >
        {MACHINE_TIERS.map((size) => {
          const option = MACHINE_TIER_SPECS[size];
          return (
            <option key={size} value={size}>
              {option.label} · {option.maxCpus} vCPUs · {option.maxRamGb} GB · $
              {monthlyPriceUsd(size)}/mo
            </option>
          );
        })}
      </select>
    </label>
  );
}
