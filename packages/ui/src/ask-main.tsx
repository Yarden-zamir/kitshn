// The standalone /ask/<askId> entry. It never imports the main app or the map (bundle-guard.ts checks it).
import type { AskId } from "@kitshn/core/client";
import { Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import { PlanBoundary } from "./lib/PlanBoundary.tsx";
import { animatePresses } from "./lib/press.ts";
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
  const requests = demo ? (await import("./ask/demo-requests.ts")).demoRequests() : null;
  const askId = (fromPath ? decodeURIComponent(fromPath) : demo ? "request-share" : null) as AskId | null;
  createRoot(root).render(
    <PlanBoundary>
      <ReloadPrompt />
      <OpenPrompt />
      {askId === null ? (
        <main className="ask">
          {mapLink}
          <p className="ask-note">This link has no request.</p>
        </main>
      ) : (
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
      )}
    </PlanBoundary>,
  );
};
void start();
