import type { ReactNode } from "react";
import { cx } from "./cx.ts";

export type TagTone = "stone" | "plain" | "accent" | "green" | "coral" | "warning" | "info" | "violet";

export function Tag({ tone = "plain", children }: { readonly tone?: TagTone; readonly children: ReactNode }) {
  return <span className={cx("tag", tone !== "stone" && tone)}>{children}</span>;
}
