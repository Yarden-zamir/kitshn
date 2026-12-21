import type { ReactNode } from "react";
import "./illustrated.css";

export function IllustratedHeader({
  title,
  action,
  children,
}: {
  title: "Sharing" | "Inbox";
  action: ReactNode;
  children: ReactNode;
}) {
  return (
    <header className="illustrated" data-scene={title}>
      <div>
        <strong>
          <svg width="26" height="26" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
            <rect x="6" y="1" width="2" height="1.6" rx=".5" />
            <rect x="2" y="3.4" width="10" height="1.5" rx=".75" />
            <path d="M3 5.6h8v5q0 1.6-1.6 1.6H4.6Q3 12.2 3 10.6Z" />
            <rect x=".8" y="6.8" width="12.4" height="1.4" rx=".7" />
          </svg>
          kitshn
        </strong>
        {action}
      </div>
      <h1>{title}</h1>
      <div className="scene-caption">{children}</div>
    </header>
  );
}
