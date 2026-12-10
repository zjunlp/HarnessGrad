import type { ReactNode } from 'react';

export function FilterBar({ label, className = '', children }: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return <div className={'flex min-w-0 flex-wrap items-center gap-2 ' + className}
    role="region" aria-label={label}>{children}</div>;
}
