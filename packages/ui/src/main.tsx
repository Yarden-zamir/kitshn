import { PlanBoundary } from "./lib/PlanBoundary.tsx";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.tsx";
import { applyTheme, readTheme } from "./app/theme.ts";
import { httpRoomsSource } from "./rooms/source.ts";
import "./styles/tokens.css";
import "./styles/primitives.css";
import "./styles/controls.css";
import "./ask/ask.css";
import "./rooms/rooms.css";
import "./viewers/viewers.css";
import "./panels/panels.css";
import "./app/app.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root");
applyTheme(readTheme());

const demo = new URLSearchParams(window.location.search).get("demo") === "1";
const start = async () => {
  // The demo graph loads only in demo mode, so the attached app does not ship it.
  const source = demo ? (await import("./rooms/demo.ts")).demoRoomsSource() : httpRoomsSource;
  createRoot(root).render(
    <PlanBoundary>
      <App demo={demo} source={source} />
    </PlanBoundary>,
  );
};
void start();
