// An owner turned combined approvals on or off after this page loaded, so its requests are refused until it loads again.
// A reload can discard unfinished work, so the viewer picks the moment.
import { useSyncExternalStore } from "react";
import { pageIsStale, watchStalePage } from "../lib/identity-enabled.ts";
import { Button } from "../primitives/Button.tsx";

export function StaleBanner({ onReload }: { readonly onReload: () => void }) {
  if (!useSyncExternalStore(watchStalePage, pageIsStale)) return null;
  return (
    <div className="pause-banner" role="status">
      <span className="pause-banner-text">
        The access rules of this kitshn changed. Finish what you are writing, then reload this page.
      </span>
      <Button size="sm" onClick={onReload}>
        Reload
      </Button>
    </div>
  );
}
