import type { ReactNode } from "react";
import "./sticky-form-layout.css";

export default function StickyFormLayout({ children, sidebar, sidebarLabel }: {
  children: ReactNode;
  sidebar: ReactNode;
  sidebarLabel: string;
}) {
  return (
    <div className="sticky-form-layout">
      <div className="sticky-form-layout__grid">
        <div className="sticky-form-layout__fields">{children}</div>
        <aside className="sticky-form-layout__aside" aria-labelledby={sidebarLabel}>{sidebar}</aside>
      </div>
    </div>
  );
}
