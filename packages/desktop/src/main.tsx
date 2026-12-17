import { createRoot } from "react-dom/client";
import "../../ui/src/styles/tokens.css";
import "../../ui/src/styles/primitives.css";
import "./desktop.css";
import { Desktop } from "./Desktop.tsx";

createRoot(document.getElementById("root")!).render(<Desktop />);
