import type { ReactNode } from 'react';

interface PageHeaderProps {
  title: ReactNode;
  titleId?: string;
  badge?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  className?: string;
  id?: string;
}

export default function PageHeader({ title, titleId, badge, subtitle, actions, className, id }: PageHeaderProps) {
  return <header id={id} className={className ? 'page-head ' + className : 'page-head'}>
    <div className="min-w-0 flex-[1_1_16rem]">
      <div className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1">
        <h1 id={titleId} className="min-w-0 tracking-[-0.02em] [overflow-wrap:anywhere]">{title}</h1>
        {badge}
      </div>
      {subtitle != null && <div className="mt-0.5 text-[0.8125rem] text-muted">{subtitle}</div>}
    </div>
    {actions != null && <div className="flex min-h-9 min-w-0 flex-wrap items-center justify-end gap-2">
      {actions}
    </div>}
  </header>;
}
