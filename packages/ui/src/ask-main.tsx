// The standalone /ask/<askId> entry. It never imports the main app or the map (bundle-guard.ts checks it).
import type { AskId } from "@kitshn/core/client";
import { Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import { PlanBoundary } from "./lib/PlanBoundary.tsx";
import { AskApp } from "./ask/AskApp.tsx";
import { animatePresses } from "./lib/press.ts";
import { httpSource, keptAsRequest, type AskSource } from "./ask/source.ts";
import { OpenPrompt } from "./primitives/OpenPrompt.tsx";
import { ReloadPrompt } from "./primitives/ReloadPrompt.tsx";
import "./styles/tokens.css";
import "./styles/lift.css";
import "./styles/primitives.css";
import "./ask/ask.css";

const root = document.getElementById("root");
if (!root) throw new Error("ask.html has no #root");
animatePresses();

const demo = new URLSearchParams(window.location.search).get("demo") === "1";
// The Worker validates the id; the page only needs the path segment.
const fromPath = window.location.pathname.split("/")[2];

const DeployAsk = lazy(() => import("./ask/DeployAsk.tsx"));
const MobileInbox = lazy(() => import("./ask/WebInbox.tsx"));
const RequestInbox = lazy(async () => ({ default: (await import("./ask/RequestInbox.tsx")).RequestInbox }));

/** A page of its own has no other way back. */
const MAP = demo ? "/?demo=1" : "/";
const toMap = () => location.replace(MAP);
const mapLink = (
  <a className="btn ask-out" href={MAP}>
    ‹ Open the map
  </a>
);

const start = async () => {
  if (fromPath?.startsWith("client-")) {
    const id = /^\/ask\/client-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(location.pathname)?.[1];
    const ClientConsent = lazy(() => import("./ask/ClientConsent.tsx"));
    createRoot(root).render(
      <PlanBoundary>
        <Suspense fallback={<p className="ask-note">Loading app access…</p>}>
          <ReloadPrompt />
          <OpenPrompt />
          {id ? <ClientConsent connectionId={id} /> : <p className="ask-note">Invalid app access link.</p>}
        </Suspense>
      </PlanBoundary>,
    );
    return;
  }
  if (fromPath?.startsWith("oauth-")) {
    const id = fromPath.slice("oauth-".length);
    const AppConsent = lazy(() => import("./ask/AppConsent.tsx"));
    const source = demo ? (await import("./ask/demo-apps.ts")).demoApps() : undefined;
    createRoot(root).render(
      <PlanBoundary>
        <Suspense fallback={<p className="ask-note">Loading app access…</p>}>
          <ReloadPrompt />
          <OpenPrompt />
          <AppConsent requestId={id} {...(source && { source })} />
        </Suspense>
      </PlanBoundary>,
    );
    return;
  }
  const source: AskSource = demo ? (await import("./ask/demo.ts")).demoSource() : httpSource;
  const requests = demo ? (await import("./ask/demo-requests.ts")).demoRequests() : null;
  const askId = (fromPath ? decodeURIComponent(fromPath) : demo ? "ask-deploy" : null) as AskId | null;
  // An older link says it itself. Every other one is the same address, whichever way the request asks.
  const several =
    new URLSearchParams(location.search).get("request") === "1" ||
    (askId !== null && !demo && (await keptAsRequest(askId)));
  createRoot(root).render(
    <PlanBoundary>
      <ReloadPrompt />
      <OpenPrompt />
      {askId === null ? (
        <main className="ask">
          {mapLink}
          <p className="ask-note">This link has no request.</p>
        </main>
      ) : several ? (
        <main className="ask">
          {mapLink}
          <Suspense fallback={<p className="ask-note">Loading request…</p>}>
            {requests ? (
              <RequestInbox source={requests} opened={askId} onEmpty={toMap} />
            ) : (
              <MobileInbox opened={askId} onEmpty={toMap} />
            )}
          </Suspense>
        </main>
      ) : (
        <AskApp
          askId={askId}
          source={source}
          deployOf={(props) => (
            <Suspense fallback={props.screen({ approve: "Approve", onApprove: null })}>
              <DeployAsk {...props} />
            </Suspense>
          )}
        />
      )}
    </PlanBoundary>,
  );
};
void start();
