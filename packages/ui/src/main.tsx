import { PlanBoundary } from "./lib/PlanBoundary.tsx";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.tsx";
import { applyTheme, readTheme } from "./app/theme.ts";
import { httpRoomsSource } from "./rooms/source.ts";
import { watchInstall } from "./lib/install.ts";
import { animatePresses } from "./lib/press.ts";
import "./styles/tokens.css";
import "./styles/lift.css";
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
animatePresses();
watchInstall();

const demoMap = new URLSearchParams(window.location.search).get("demo");
const demo = demoMap === "1" || demoMap === "large" || demoMap === "view";
const start = async () => {
  // The demo graph loads only in demo mode, so the attached app does not ship it.
  const source = !demo
    ? httpRoomsSource
    : demoMap === "large"
      ? (await import("./rooms/demo-large.ts")).largeDemoSource()
      : demoMap === "view"
        ? (await import("./rooms/demo-view.ts")).viewDemoSource()
        : (await import("./rooms/demo.ts")).demoRoomsSource();
  createRoot(root).render(
    <PlanBoundary>
      <App demo={demo} source={source} />
    </PlanBoundary>,
  );
};
void start();
