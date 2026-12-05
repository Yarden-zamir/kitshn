// The standalone /join/device entry: the page of a device invite link. It never imports the main app or the map
// (bundle-guard.ts checks it), because a stranger opens it with no login.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { JoinPage } from "./join/JoinPage.tsx";
import "./styles/tokens.css";
import "./styles/primitives.css";
import "./join/join.css";

const root = document.getElementById("root");
if (!root) throw new Error("join.html has no #root");
createRoot(root).render(
  <StrictMode>
    <JoinPage origin={window.location.origin} hash={window.location.hash} />
  </StrictMode>,
);
