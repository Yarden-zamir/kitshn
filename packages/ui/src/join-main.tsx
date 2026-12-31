// The standalone /join/device entry: the page of a device invite link. A stranger opens it with no login, so it is its
// own build (vite.join.config.ts) below the public `/join/` path and shares no chunk with the map.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { JoinPage } from "./join/JoinPage.tsx";
import { animatePresses } from "./lib/press.ts";
import "./styles/tokens.css";
import "./styles/lift.css";
import "./styles/primitives.css";
import "./join/join.css";

const root = document.getElementById("root");
if (!root) throw new Error("join.html has no #root");
animatePresses();
createRoot(root).render(
  <StrictMode>
    <JoinPage
      origin={window.location.origin}
      hash={window.location.hash}
      demo={new URLSearchParams(window.location.search).get("demo") === "1"}
    />
  </StrictMode>,
);
