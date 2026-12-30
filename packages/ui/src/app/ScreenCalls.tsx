// Who opened something on this page from outside, by name, and what still waits for a press (`access/screen-calls`). It takes
// no focus: somebody can type on, and answers when they like.
import { useSyncExternalStore } from "react";
import { plain } from "../ask/RequestText.tsx";
import { pauseView } from "../lib/page-questions.ts";
import { dropLine, dropLinesOf, screenLines, watchScreenLines } from "../lib/screen-calls.ts";
import { Button } from "../primitives/Button.tsx";
import { Icon } from "../primitives/Icons.tsx";
import "./screen-calls.css";

export function ScreenCalls() {
  const lines = useSyncExternalStore(watchScreenLines, screenLines);
  if (lines.length === 0) return null;
  return (
    <div className="screen-calls" role="status" aria-label="Opened from outside">
      {lines.map(({ id, from, what, open }) => {
        const name = plain(from.name);
        return (
          <div key={id} className="screen-call">
            <span>
              <strong>{name}</strong> {open === null ? plain(what.did) : `wants to ${plain(what.want)}`}
            </span>
            {open !== null && (
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  dropLine(id);
                  open();
                }}
              >
                Yes, show it
              </Button>
            )}
            <Button
              size="sm"
              onClick={() => {
                pauseView(from.id);
                dropLinesOf(from.id);
              }}
            >
              Pause {name}
            </Button>
            <Button size="sm" icon aria-label={`Close the line of ${name}`} onClick={() => dropLine(id)}>
              <Icon name="x" />
            </Button>
          </div>
        );
      })}
    </div>
  );
}
