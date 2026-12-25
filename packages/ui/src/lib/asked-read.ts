// A read that needs approvals. The page never asks by itself: a person presses Ask, the page says who still has to
// approve, and the answer shows in the same place.
import { useRef, useState } from "react";
import { mapRequestWatcher } from "./map-requests.ts";
import { ASK, PluginOpRefused, type ReadCall } from "./plugin-op.ts";

export type Asked =
  | { readonly at: "idle" | "asking" }
  /** `byHand`: this page does not hear about the request, so the person looks again. */
  | { readonly at: "waits"; readonly link: string; readonly text: string; readonly byHand: boolean };

const IDLE: Asked = { at: "idle" };

export function useAskedRead() {
  const [asked, setAsked] = useState<Asked>(IDLE);
  /** Another read of this place took over. */
  const latest = useRef(0);
  const ask = <T>(
    read: (call: ReadCall) => Promise<T>,
    onData: (data: T) => void,
    onProblem: (error: unknown) => void,
  ) => {
    const mine = ++latest.current;
    const holds = () => latest.current === mine;
    // Before the call: an answer after a change of the login belongs to nobody here.
    const watch = mapRequestWatcher();
    const over = (then: () => void) => {
      if (!holds()) return;
      setAsked(IDLE);
      then();
    };
    const send = () => {
      setAsked({ at: "asking" });
      read(ASK).then(
        (data) => over(() => onData(data)),
        (error: unknown) => {
          const request = error instanceof PluginOpRefused ? error.request : null;
          if (request === null) return over(() => onProblem(error));
          if (!holds()) return;
          const { askId, combined } = request;
          const link = `/ask/${encodeURIComponent(askId)}${combined ? "?request=1" : ""}`;
          // An ordinary request is in no list that this page follows. There, not to be listed would mean that it ended.
          const follow = combined ? watch : undefined;
          const waits = (text: string) => {
            if (holds()) setAsked({ at: "waits", link, text, byHand: !follow });
          };
          waits(
            follow ? "Waiting for approval." : "Waiting for approval. Press Show once somebody approved.",
          );
          follow?.(askId, {
            retry: null,
            reader: {
              waits,
              ready: () => holds() && send(),
              closed: () => over(() => onProblem(new Error("The request ended without all approvals."))),
            },
          });
        },
      );
    };
    send();
  };
  const reset = () => {
    latest.current++;
    setAsked(IDLE);
  };
  return { asked, ask, reset };
}
