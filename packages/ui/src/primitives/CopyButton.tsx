import { useEffect, useState } from "react";
import { Button } from "./Button.tsx";

type Copy = "idle" | "copied" | "failed";
const COPY_TEXT: Record<Copy, string> = { idle: "Copy", copied: "Copied", failed: "Copy failed" };
export const COPY_RESET_MS = 1500;

/** Copies `text` and says so in its label for a moment. `label` names what it copies for screen readers. */
export function CopyButton({
  text,
  label,
  idle = "Copy",
}: {
  readonly text: string;
  readonly label: string;
  readonly idle?: string;
}) {
  const [copy, setCopy] = useState<Copy>("idle");

  useEffect(() => {
    if (copy === "idle") return;
    const timer = setTimeout(() => setCopy("idle"), COPY_RESET_MS);
    return () => clearTimeout(timer);
  }, [copy]);

  return (
    <Button
      size="sm"
      aria-label={label}
      onClick={() =>
        (navigator.clipboard?.writeText(text) ?? Promise.reject()).then(
          () => setCopy("copied"),
          () => setCopy("failed"),
        )
      }
    >
      <span aria-live="polite">{copy === "idle" ? idle : COPY_TEXT[copy]}</span>
    </Button>
  );
}
