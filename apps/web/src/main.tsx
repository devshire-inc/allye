// ALY-272 D-11: first import, so `beforeinstallprompt` is captured before any lazy chunk loads.
import "./lib/pwa/install-capture";
import { createRoot } from "react-dom/client";
import { clearRetiredSwitchKeys } from "@v2/switch";
import App from "./App.tsx";
import "./index.css";

// ALY-78: v2 is the only UI; drop the retired switch keys once per page load.
clearRetiredSwitchKeys();

createRoot(document.getElementById("root")!).render(<App />);
