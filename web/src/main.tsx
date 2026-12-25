import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./glass.css";
import "./app.css";
import "./coss.css";
import { App } from "./App";
import { InstallAppProvider } from "./InstallApp";

createRoot(document.getElementById("root")!).render(<StrictMode><InstallAppProvider><App /></InstallAppProvider></StrictMode>);

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/service-worker.js").catch((error: unknown) => console.warn("QCaller offline page unavailable", error));
}
