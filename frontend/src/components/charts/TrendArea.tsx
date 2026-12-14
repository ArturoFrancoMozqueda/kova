import { useId } from "react";

type TrendPoint = {
  label: string;
  value: number | null;
  previous?: number | null;
};

const left = 52;
const right = 694;
const height = 195;

export function TrendArea({ label, points, selectedIndex, reference, formatAxis }: {
  label: string;
  points: readonly TrendPoint[];
  selectedIndex?: number;
  reference?: number;
  formatAxis?: (value: number) => string;
}) {
  const gradient = useId();
  if (points.length === 0) return null;

  const current = points.flatMap(({ value }, index) => value === null ? [] : [{ index, value }]);
  const comparison = points.flatMap(({ previous }, index) => previous == null ? [] : [{ index, value: previous }]);
  const values = [...current, ...comparison].map(({ value }) => value);
  const low = Math.min(0, reference ?? 0, ...values);
  const high = Math.max(1, reference ?? 0, ...values);
  const x = (index: number) => left + index / Math.max(1, points.length - 1) * (right - left);
  const y = (value: number) => 180 - (value - low) / (high - low) * 154;
  const coordinates = ({ index, value }: { index: number; value: number }) => `${x(index)},${y(value)}`;
  const axisValues = [high, (high + low) / 2, low];
  const last = points.length - 1;
  const tickIndices = [...new Set([0, Math.floor(last / 3), Math.floor(last * 2 / 3), last])];
  const baseline = y(0);
  const currentLine = current.map(coordinates).join(" ");

  return (
    <div className="flex min-w-0 gap-3">
      {formatAxis && <div className="relative hidden h-56 w-10 shrink-0 text-right text-xs tabular-nums text-kova-muted sm:block" aria-hidden="true">
        {axisValues.map(value => (
          <span key={value} className="absolute right-0 -translate-y-1/2" style={{ top: `${y(value) / height * 100}%` }}>
            {formatAxis(value)}
          </span>
        ))}
      </div>}
      <div className="min-w-0 flex-1">
        <svg viewBox={`45 0 660 ${height}`} preserveAspectRatio="none" className="h-44 w-full sm:h-56" role="img" aria-label={label}>
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--kova-blue)" stopOpacity="0.22" />
              <stop offset="100%" stopColor="var(--kova-blue)" stopOpacity="0.02" />
            </linearGradient>
          </defs>
          {axisValues.map(value => <line key={value} x1={left} x2={right} y1={y(value)} y2={y(value)} stroke="var(--kova-border)" strokeDasharray="4 5" vectorEffect="non-scaling-stroke" />)}
          {reference !== undefined && <line x1={left} x2={right} y1={y(reference)} y2={y(reference)} stroke="var(--kova-tertiary)" strokeDasharray="5 5" vectorEffect="non-scaling-stroke" />}
          {comparison.length > 0 && <polyline data-series="previous" points={comparison.map(coordinates).join(" ")} fill="none" stroke="var(--kova-tertiary)" strokeWidth="1.75" strokeDasharray="5 5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
          {current.length > 0 && <>
            <polygon points={`${x(current[0].index)},${baseline} ${currentLine} ${x(current[current.length - 1].index)},${baseline}`} fill={`url(#${gradient})`} />
            <polyline data-series="current" points={currentLine} fill="none" stroke="var(--kova-blue)" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          </>}
          {current.length === 1 && <circle cx={x(current[0].index)} cy={y(current[0].value)} r="3" fill="var(--kova-blue)" />}
          {selectedIndex !== undefined && <line x1={x(selectedIndex)} x2={x(selectedIndex)} y1="20" y2="182" stroke="var(--kova-blue)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />}
        </svg>
        <div className="mb-3 flex justify-between gap-2 text-xs tabular-nums text-kova-muted" aria-hidden="true">
          {tickIndices.map(index => <span key={index}>{points[index].label}</span>)}
        </div>
      </div>
    </div>
  );
}
