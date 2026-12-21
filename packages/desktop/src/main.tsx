import { createRoot } from "react-dom/client";
import "../../ui/src/styles/tokens.css";
import "../../ui/src/styles/primitives.css";
import "./desktop.css";
import { RequestPrompt } from "../../ui/src/ask/RequestPrompt.tsx";
import { Desktop } from "./Desktop.tsx";

createRoot(document.getElementById("root")!).render(<Desktop Prompt={RequestPrompt} />);
