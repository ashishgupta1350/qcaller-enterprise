import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Download } from "lucide-react";
import { Modal } from "./ui";

interface BrowserInstallPrompt extends Event {
  prompt: () => Promise<unknown>;
}

type PhonePlatform = "ios" | "android" | "other";

const displayMode = window.matchMedia("(display-mode: standalone)");
const installed = () => displayMode.matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
const platform: PhonePlatform = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  ? "ios" : /Android/.test(navigator.userAgent) ? "android" : "other";

const InstallContext = createContext<{ available: boolean; prompt: () => Promise<boolean> }>(null!);

export function InstallAppProvider({ children }: { children: ReactNode }) {
  const [installPrompt, setInstallPrompt] = useState<BrowserInstallPrompt | null>(null);
  const [isInstalled, setIsInstalled] = useState(installed);

  useEffect(() => {
    const capturePrompt = (event: Event) => {
      setInstallPrompt(event as BrowserInstallPrompt);
    };
    const markInstalled = () => { setIsInstalled(true); setInstallPrompt(null); };
    const updateDisplay = () => setIsInstalled(installed());
    window.addEventListener("beforeinstallprompt", capturePrompt);
    window.addEventListener("appinstalled", markInstalled);
    displayMode.addEventListener("change", updateDisplay);
    return () => {
      window.removeEventListener("beforeinstallprompt", capturePrompt);
      window.removeEventListener("appinstalled", markInstalled);
      displayMode.removeEventListener("change", updateDisplay);
    };
  }, []);

  const prompt = async () => {
    if (!installPrompt) return false;
    setInstallPrompt(null);
    try {
      await installPrompt.prompt();
      return true;
    } catch {
      return false;
    }
  };

  return <InstallContext.Provider value={{ available: !isInstalled && (installPrompt !== null || platform !== "other"), prompt }}>
    {children}
  </InstallContext.Provider>;
}

export function InstallAppButton({ className = "btn btn-glass" }: { className?: string }) {
  const { available, prompt } = useContext(InstallContext);
  const [help, setHelp] = useState(false);
  const close = () => setHelp(false);

  return <>
    {available && <button type="button" className={className} onClick={async () => { if (!(await prompt())) setHelp(true); }}>
      <Download aria-hidden="true" /> Install app
    </button>}
    {help && <Modal title="Install QCaller Admin" onClose={close} foot={<button className="btn btn-primary" onClick={close}>Done</button>}>
      {platform === "ios" ? <p>Sign in to QCaller in Safari first. Tap <b>Share</b>, then <b>Add to Home Screen</b>. Turn on <b>Open as Web App</b> if shown, then tap <b>Add</b>.</p>
        : platform === "android" ? <p>Open this page in Chrome. In the browser menu, choose <b>Install</b> or <b>Add to Home screen</b> and confirm.</p>
          : <p>Open your browser menu and choose <b>Install QCaller Enterprise</b> if available.</p>}
      <p className="small muted">Open QCaller Admin from your Home Screen. Use your existing QCaller account if asked to sign in.</p>
    </Modal>}
  </>;
}
