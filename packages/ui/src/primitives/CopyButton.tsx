import { useEffect, useState } from "react";
import { Button } from "./Button.tsx";
import { Icon } from "./Icons.tsx";

type Copy = "idle" | "copied" | "failed";
const COPY_TEXT: Record<Copy, string> = { idle: "Copy", copied: "Copied", failed: "Copy failed" };
export const COPY_RESET_MS = 1500;

/** Copies `text` and says so in its label for a moment. `label` names what it copies for screen readers. */
export function CopyButton({
  text,
  label,
  idle = "Copy",
  icon = false,
}: {
  readonly text: string;
  readonly label: string;
  readonly idle?: string;
  /** Only a sign, for a place where words would crowd what it copies. */
  readonly icon?: boolean;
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
      icon={icon}
      aria-label={label}
      onClick={() =>
        (navigator.clipboard?.writeText(text) ?? Promise.reject()).then(
          () => setCopy("copied"),
          () => setCopy("failed"),
        )
      }
    >
      {icon ? (
        <>
          <Icon name={copy === "copied" ? "check" : copy === "failed" ? "x" : "copy"} />
          <span className="sr-only" aria-live="polite">
            {copy === "idle" ? "" : COPY_TEXT[copy]}
          </span>
        </>
      ) : (
        <span aria-live="polite">{copy === "idle" ? idle : COPY_TEXT[copy]}</span>
      )}
    </Button>
  );
}
