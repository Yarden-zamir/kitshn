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
      {lines.map(({ id, from, what, state, act }) => {
        const name = plain(from.name);
        const press = () => {
          dropLine(id);
          act?.show();
        };
        const says = {
          waits: `wants to ${plain(what.want)}`,
          opened: plain(what.did),
          over: `wanted to ${plain(what.want)}. This page shows another Screen now, so nothing opened.`,
        }[state];
        return (
          <Toast
            key={id}
            // One with a button stays until somebody presses it, or for as long as `addLine` says.
            fades={act === null}
            action={
              act
                ? { label: state === "waits" ? "Yes, show it" : `Back to ${plain(act.name)}`, onClick: press }
                : undefined
            }
            onDismiss={() => dropLine(id)}
          >
            <span className="screen-call">
              <span>
                {name} {says}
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
