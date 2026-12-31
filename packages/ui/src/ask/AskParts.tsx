import type { ReactNode } from "react";

/** The words of History for a change can be long. Two lines are enough in the title, and the details hold all of them. */
export const Title = ({ op, children }: { readonly op: string; readonly children: ReactNode }) =>
  op === "change.undo" ? <span className="decision-title-cut">{children}</span> : children;

/** The exact end of the access. Above it stands in short. */
export const AccessEnds = ({ at }: { readonly at: string | null }) =>
  at && (
    <section className="ask-part" aria-label="Access ends">
      <div className="ask-op-line">
        <span className="label">Access ends</span> {at}
      </div>
    </section>
  );
