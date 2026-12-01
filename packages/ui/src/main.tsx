import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.tsx";
import { applyTheme, readTheme } from "./app/theme.ts";
import "./styles/tokens.css";
import "./styles/primitives.css";
import "./app/app.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root");
applyTheme(readTheme());
createRoot(root).render(
  <StrictMode>
    <App demo={new URLSearchParams(window.location.search).get("demo") === "1"} />
  </StrictMode>,
);
