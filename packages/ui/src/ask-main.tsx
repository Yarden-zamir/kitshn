// The standalone /ask/<askId> entry. It never imports the main app or the map (bundle-guard.ts checks it).
import type { AskId } from "@kitshn/core/client";
import { StrictMode } from "react";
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

const start = async () => {
  const source: AskSource = demo ? (await import("./ask/demo.ts")).demoSource() : httpSource;
  const askId = (fromPath ? decodeURIComponent(fromPath) : demo ? "ask-deploy" : null) as AskId | null;
  createRoot(root).render(
    <StrictMode>
      {askId === null ? (
        <p className="ask-note">This link has no ask.</p>
      ) : (
        <AskApp askId={askId} source={source} />
      )}
    </StrictMode>,
  );
};
void start();
