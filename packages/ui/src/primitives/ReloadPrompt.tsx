// The one place that says "this tab has to reload" (lib/reload.ts), on the map and on the Approval page.
import { useEffect, useSyncExternalStore } from "react";
import {
  askReload,
  cancelReload,
  type ReloadReason,
  reloadAnyway,
  reloadView,
  watchPage,
  watchReload,
} from "../lib/reload.ts";
import { ALSO_ENDS, signInOver, STUCK } from "../lib/sign-in-over.ts";
import { Button } from "./Button.tsx";

const LABEL: Readonly<Record<ReloadReason, string>> = {
  version: "New version",
  login: "Sign in again",
  rules: "Access rules changed",
};

export function ReloadPrompt({ reload }: { readonly reload?: () => void }) {
  useEffect(() => watchPage(reload), [reload]);
  const { reason, held, asked } = useSyncExternalStore(watchReload, reloadView);
  if (reason === null) return null;
  const waits = held && asked;
  const over = reason === "login" ? signInOver() : null;
  return (
    <div className="reload-prompt" role="status">
      {waits ? (
        <>
          <span>You have unfinished work here. This tab reloads when you are done.</span>
          <Button size="sm" onClick={cancelReload}>
            Not now
          </Button>
          <Button size="sm" variant="danger" onClick={reloadAnyway}>
            Lose it and reload
          </Button>
        </>
      ) : over ? (
        <>
          <span>{over === "stuck" ? STUCK : `Your login ended. ${ALSO_ENDS}`}</span>
          <Button size="sm" variant="primary" onClick={askReload}>
            {over === "stuck" ? "Reload" : "Sign in"}
          </Button>
        </>
      ) : (
        <Button size="sm" variant="primary" onClick={askReload}>
          {LABEL[reason]} <span aria-hidden="true">↻</span>
        </Button>
      )}
    </div>
  );
}
