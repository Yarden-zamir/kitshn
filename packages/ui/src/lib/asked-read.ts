// A read that needs approvals. The page never asks by itself: a person presses Ask, the page says who still has to
// approve, and the answer shows in the same place.
import { useEffect, useRef, useState } from "react";
import { mapRequestWatcher } from "./map-requests.ts";
import { ASK, PluginOpRefused, type ReadCall } from "./plugin-op.ts";

export type Asked =
  | { readonly at: "idle" | "asking" }
  | {
      readonly at: "waits";
      readonly link: string;
      readonly text: string;
      /** This page does not hear about the request, so the person looks again. */
      readonly byHand: boolean;
      readonly stop: () => void;
    };

const IDLE: Asked = { at: "idle" };

/** `byHand`: what the person does after the yes, where this page does not hear about the request. */
export function useAskedRead(byHand = "Press Show once somebody approved.") {
  const [asked, setAsked] = useState<Asked>(IDLE);
  /** The read of this place, until its answer is there or somebody stops it. */
  const latest = useRef<{
    readonly over: AbortController;
    unfollow?: (() => void) | undefined;
    combined?: boolean;
  }>(undefined);
  const end = () => {
    latest.current?.over.abort();
    latest.current?.unfollow?.();
    latest.current = undefined;
  };
  // Nobody sees the answer any more, so nothing goes out for it.
  useEffect(() => end, []);
  const reset = () => {
    end();
    setAsked(IDLE);
  };
  const ask = <T>(
    read: (call: ReadCall) => Promise<T>,
    onData: (data: T) => void,
    onProblem: (error: unknown) => void,
  ) => {
    // Show looks for the approvals of the request that waits here. It is no new question.
    const looksAgain = asked.at === "waits" && latest.current?.combined === true;
    end();
    const mine: NonNullable<typeof latest.current> = { over: new AbortController() };
    latest.current = mine;
    const holds = () => latest.current === mine;
    // Before the call: an answer after a change of the login belongs to nobody here.
    const watch = mapRequestWatcher();
    const over = (then: () => void) => {
      if (!holds()) return;
      mine.unfollow?.();
      latest.current = undefined;
      setAsked(IDLE);
      then();
    };
    const send = (repeats: boolean) => {
      setAsked({ at: "asking" });
      read({ ...ASK, signal: mine.over.signal, ...(repeats ? { repeats } : {}) }).then(
        (data) => over(() => onData(data)),
        (error: unknown) => {
          const request = error instanceof PluginOpRefused ? error.request : null;
          if (request === null) return over(() => onProblem(error));
          if (!holds()) return;
          const { askId, combined } = request;
          mine.combined = combined;
          const link = `/ask/${encodeURIComponent(askId)}${combined ? "?request=1" : ""}`;
          // An ordinary request is in no list that this page follows. There, not to be listed would mean that it ended.
          const follow = combined ? watch : undefined;
          const waits = (text: string, alone = false) => {
            if (holds()) setAsked({ at: "waits", link, text, byHand: alone, stop: reset });
          };
          if (!follow) return waits(`Waiting for approval. ${byHand}`, true);
          waits("Waiting for approval.");
          mine.unfollow = follow(askId, {
            retry: null,
            reader: {
              waits,
              ready: () => holds() && send(true),
              closed: () => over(() => onProblem(new Error("The request ended without all approvals."))),
              lost: () => waits(`This page does not hear about the request any more. ${byHand}`, true),
            },
          });
        },
      );
    };
    send(looksAgain);
  };
  return { asked, ask, reset };
}
