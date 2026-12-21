import { resetTime } from "@kitshn/core/usage";
import { onPlanLimit } from "./lib/op.ts";
import { Button } from "./primitives/Button.tsx";
import { StrictMode } from "react";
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
  const app = createRoot(root);
  onPlanLimit((reset) => {
    document.title = "Daily limit reached · kitshn";
    app.render(
      <main className="plan-limit">
        <section role="alert">
          <div className="label">kitshn · Cloudflare free plan</div>
          <h1>Daily limit reached</h1>
          <p>
            Cloudflare paused access to kitshn. The limit resets at{" "}
            <strong>
              <time dateTime={new Date(reset).toISOString()}>{resetTime(reset)}</time>
            </strong>
            .
          </p>
          <p>Reload the map after the reset. Check any recent changes before trying them again.</p>
          <Button variant="primary" onClick={() => location.reload()}>
            Reload map
          </Button>
        </section>
      </main>,
    );
  });
  app.render(
    <StrictMode>
      <App demo={demo} source={source} />
    </StrictMode>,
  );
};
void start();
