// The one place that says "this tab has to reload" (lib/reload.ts), on the map and on the Approval page.
import { useEffect, useSyncExternalStore } from "react";
import { askReload, cancelReload, reloadAnyway, reloadView, watchPage, watchReload } from "../lib/reload.ts";
import { Button } from "./Button.tsx";

export function ReloadPrompt({ reload }: { readonly reload?: () => void }) {
  useEffect(() => watchPage(reload), [reload]);
  const { reason, held, asked } = useSyncExternalStore(watchReload, reloadView);
  if (reason === null) return null;
  const waits = held && asked;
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
      ) : (
        <Button size="sm" variant="primary" onClick={askReload}>
          {reason === "login" ? "Sign in again" : "New version"} <span aria-hidden="true">↻</span>
        </Button>
      )}
    </div>
  );
}
