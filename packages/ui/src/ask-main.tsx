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

const DeployAsk = lazy(() => import("./ask/DeployAsk.tsx"));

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
              <DeployAsk {...props} />
            </Suspense>
          )}
        />
      )}
    </StrictMode>,
  );
};
void start();
