import type { ReactNode } from 'react';

interface MetricTileProps {
  label: ReactNode;
  value: ReactNode;
  title?: string;
  prominent?: boolean;
}

export default function MetricTile({ label, value, title, prominent = false }: MetricTileProps) {
  return <div className="min-w-0 rounded-lg border border-line bg-inset px-3 py-2">
    <dt className="text-[0.6875rem] font-medium tracking-wider text-muted uppercase">{label}</dt>
    <dd className={'m-0 mt-1 font-mono font-semibold tabular-nums [overflow-wrap:anywhere] '
      + (prominent ? 'text-2xl/7' : 'text-[1.375rem]/7')} title={title}>{value}</dd>
  </div>;
}
