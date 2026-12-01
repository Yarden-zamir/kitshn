// The main Rooms app shell. The Rooms map itself lands in WP4.2.
import { useState } from "react";
import { useLive, type LiveStatus } from "../lib/ws.ts";
import { Button } from "../primitives/Button.tsx";
import { Dot, type DotState } from "../primitives/Dot.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { Gallery } from "./Gallery.tsx";
import { applyTheme, readTheme, type Theme } from "./theme.ts";

const LIVE: Record<LiveStatus, { readonly dot: DotState; readonly text: string }> = {
  connecting: { dot: "unknown", text: "Connecting" },
  open: { dot: "online", text: "Live" },
  closed: { dot: "offline", text: "Offline" },
};

const THEME_OPTIONS = [
  { value: "system", label: "Auto" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies readonly { value: Theme; label: string }[];

export function App({ demo }: { readonly demo: boolean }) {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [gallery, setGallery] = useState(demo);
  // Demo mode has no Worker, so it opens no socket. Graph messages wait for the WP4.2 store.
  const live = useLive(() => {}, !demo);
  const status = demo ? { dot: "unknown" as const, text: "Demo" } : LIVE[live];

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">kitshn</span>
        <span className="live">
          <Dot state={status.dot} label={status.text} />
          <span aria-hidden="true">{status.text}</span>
        </span>
        <span className="grow" />
        <Tooltip content="Every shared control in one panel.">
          <Button size="sm" pressed={gallery} onClick={() => setGallery(!gallery)}>
            Primitives
          </Button>
        </Tooltip>
        <Segmented
          label="Theme"
          options={THEME_OPTIONS}
          value={theme}
          onChange={(next) => {
            applyTheme(next);
            setTheme(next);
          }}
        />
      </header>
      <main className="map dots" aria-label="Rooms map">
        <p className="map-empty label">The Rooms map arrives in WP4.2</p>
        {gallery && <Gallery onClose={() => setGallery(false)} />}
      </main>
    </div>
  );
}
