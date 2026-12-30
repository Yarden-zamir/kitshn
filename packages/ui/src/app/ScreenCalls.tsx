// Who opened something on this page from outside, by name, and what still waits for a press (`access/screen-calls`). It stands
// with the other notices and takes no focus: somebody can type on, and answers when they like.
import { useSyncExternalStore } from "react";
import { plain } from "../ask/RequestText.tsx";
import { pauseView } from "../lib/page-questions.ts";
import { dropLine, dropLinesOf, screenLines, watchScreenLines } from "../lib/screen-calls.ts";
import { Button } from "../primitives/Button.tsx";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";
import "./screen-calls.css";

export function ScreenCalls() {
  const lines = useSyncExternalStore(watchScreenLines, screenLines);
  if (lines.length === 0) return null;
  return (
    <ToastRegion>
      {lines.map(({ id, from, what, open }) => {
        const name = plain(from.name);
        const show = () => {
          dropLine(id);
          open?.();
        };
        return (
          <Toast
            key={id}
            // One that waits stays until somebody answers it, or for as long as `WAITS_MS`.
            fades={open === null}
            action={open === null ? undefined : { label: "Yes, show it", onClick: show }}
            onDismiss={() => dropLine(id)}
          >
            <span className="screen-call">
              <span>
                {name} {open === null ? plain(what.did) : `wants to ${plain(what.want)}`}
              </span>
              <Button
                size="sm"
                onClick={() => {
                  pauseView(from.id);
                  dropLinesOf(from.id);
                }}
              >
                Pause {name}
              </Button>
            </span>
          </Toast>
        );
      })}
    </ToastRegion>
  );
}
