import { Activity, StrictMode, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { resetTime } from "@kitshn/core/usage";
import { holdPage, loginExpired, loginWorks } from "./reload.ts";
import { onVisibility, tabHidden } from "./visible.ts";
import { KernelReadError, readJson } from "./kernel.ts";
import { onPlanLimit, PlanLimitError } from "./op.ts";
import "./plan-limit.css";
import { Button } from "../primitives/Button.tsx";

export function PlanBoundary({ children }: { children: ReactNode }) {
  const [reset, setReset] = useState<number | null>(null);
  // Hidden Activity detaches draft effects. Hold the page until the editors can renew their own holds.
  const release = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const stop = onPlanLimit((time) => {
      release.current ??= holdPage();
      setReset(time);
    });
    return () => {
      stop();
      release.current?.();
      release.current = null;
    };
  }, []);
  useEffect(() => {
    if (reset === null) {
      release.current?.();
      release.current = null;
    }
  }, [reset]);
  return (
    <StrictMode>
      <Activity mode={reset === null ? "visible" : "hidden"}>{children}</Activity>
      {reset !== null && <LimitNotice key={reset} reset={reset} resume={setReset} />}
    </StrictMode>
  );
}

const INTERVAL = 15 * 60_000;
function LimitNotice({ reset, resume }: { reset: number; resume: (value: null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const retry = useRef<() => void>(() => {});
  const [status, setStatus] = useState("");
  useEffect(() => {
    // A native editor can still own the top layer when React hides its DOM.
    const element = dialog.current!;
    // oxlint-disable-next-line no-restricted-properties -- it has nothing to send
    element.showModal();
    const title = document.title;
    document.title = "Daily limit reached · kitshn";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    const next = () => {
      const now = Date.now();
      return reset > now ? Math.min(now + INTERVAL, reset + Math.random() * 5000) : now + INTERVAL;
    };
    let due = next();
    const schedule = () => {
      clearTimeout(timer);
      if (!tabHidden() && !pending) timer = setTimeout(check, Math.max(0, due - Date.now()));
    };
    async function check() {
      if (tabHidden() || pending) return;
      clearTimeout(timer);
      pending = new AbortController();
      const { signal } = pending;
      setStatus("Checking access…");
      try {
        // Only a read can resume the map. Never replay a command that might have committed.
        await readJson("/api/asks/mine", {
          signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
          cache: "no-store",
        });
        if (signal.aborted) return;
        loginWorks();
        resume(null);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof KernelReadError && error.status === 401) {
          loginExpired(false);
          resume(null);
          return;
        }
        setStatus(
          error instanceof PlanLimitError
            ? "The daily limit still applies."
            : "Could not reconnect. We will try again.",
        );
        pending = undefined;
        due = next();
        schedule();
      }
    }
    retry.current = check;
    const stop = onVisibility(schedule);
    schedule();
    return () => {
      stop();
      pending?.abort();
      clearTimeout(timer);
      document.title = title;
      element.close();
    };
  }, [reset, resume]);
  return (
    // oxlint-disable-next-line react/forbid-elements -- It has nothing to send and nowhere to go back to.
    <dialog
      className="plan-limit"
      ref={dialog}
      onCancel={(event) => event.preventDefault()}
      aria-labelledby="plan-heading"
    >
      <section>
        <div className="label">kitshn · Cloudflare free plan</div>
        <h1 id="plan-heading">Daily limit reached</h1>
        <p>
          Cloudflare paused access to kitshn. The limit resets at{" "}
          <strong>
            <time dateTime={new Date(reset).toISOString()}>{resetTime(reset)}</time>
          </strong>
          .
        </p>
        <p>
          This page will try again automatically while this tab is visible. Check recent changes before
          repeating them.
        </p>
        <Button variant="primary" onClick={() => retry.current()}>
          Try again now
        </Button>
        {status && <p role="status">{status}</p>}
      </section>
    </dialog>
  );
}
