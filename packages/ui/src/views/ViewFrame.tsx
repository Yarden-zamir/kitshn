// The page of a view other than the Map: its name and toolbar in one line, then the body. It covers the
// map, which stays mounted below it, so the map keeps its place and zoom when the person comes back.
import { useId, type ReactNode } from "react";
import { VIEWS, type ViewId } from "../app/views.ts";
import { Icon } from "../primitives/Icons.tsx";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";
import "./views.css";

export function ViewFrame({
  view,
  toolbar,
  notice,
  onNotice,
  children,
}: {
  readonly view: Exclude<ViewId, "map" | "inbox">;
  readonly toolbar?: ReactNode;
  /** A short result of an action in the view, such as a refused Undo. */
  readonly notice?: string | null;
  readonly onNotice?: (notice: string | null) => void;
  readonly children: ReactNode;
}) {
  const heading = useId();
  const meta = VIEWS[view];
  return (
    <section className="view dots" aria-labelledby={heading}>
      <header className="view-head">
        <span className="view-head-icon" aria-hidden="true">
          <Icon name={meta.icon} />
        </span>
        <h1 id={heading}>{meta.label}</h1>
        {toolbar !== undefined && <div className="view-toolbar">{toolbar}</div>}
      </header>
      <div className="view-body">{children}</div>
      {notice !== null && notice !== undefined && (
        <ToastRegion>
          <Toast onDismiss={() => onNotice?.(null)}>{notice}</Toast>
        </ToastRegion>
      )}
    </section>
  );
}
