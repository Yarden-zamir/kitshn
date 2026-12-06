// The standalone /ask/<askId> entry. It never imports the main app or the map (bundle-guard.ts checks it).
import type { AskId } from "@kitshn/core/client";
import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import { AskApp } from "./ask/AskApp.tsx";
import { httpSource, type AskSource } from "./ask/source.ts";
import "./styles/tokens.css";
import "./styles/primitives.css";
import "./ask/ask.css";

const root = document.getElementById("root");
if (!root) throw new Error("ask.html has no #root");

const demo = new URLSearchParams(window.location.search).get("demo") === "1";
// The Worker validates the id; the page only needs the path segment.
const fromPath = window.location.pathname.split("/")[2];

/** Loaded only for an Ask that moves a card or Folder, with the map that its matrix diff needs. */
const MoveDiff = lazy(() => import("./ask/MoveDiff.tsx"));
/** Loaded only for the first deploy of an app: its Room, Wires, machine and env (`ask.deploy`). It shares the chunk of
 * MoveDiff (see there). */
const DeployAsk = lazy(() => import("./ask/MoveDiff.tsx").then((module) => ({ default: module.DeployAsk })));
const loadMap = async () =>
  demo
    ? { graph: (await import("./rooms/demo.ts")).demoGraph(Date.now()), complete: true }
    : (await import("./lib/map.ts")).readMap();

const start = async () => {
  const source: AskSource = demo ? (await import("./ask/demo.ts")).demoSource() : httpSource;
  const askId = (fromPath ? decodeURIComponent(fromPath) : demo ? "ask-deploy" : null) as AskId | null;
  createRoot(root).render(
    <StrictMode>
      {askId === null ? (
        <p className="ask-note">This link has no ask.</p>
      ) : (
        <AskApp
          askId={askId}
          source={source}
          deployOf={(props) => (
            <Suspense fallback={<div className="ask-body">{props.intro}</div>}>
              <DeployAsk {...props} loadMap={loadMap} />
            </Suspense>
          )}
          moveOf={(ask, now) =>
            ask.op.endsWith(".move") ? (
              <Suspense>
                <MoveDiff ask={ask} now={now} load={loadMap} />
              </Suspense>
            ) : null
          }
        />
      )}
    </StrictMode>,
  );
};
void start();
