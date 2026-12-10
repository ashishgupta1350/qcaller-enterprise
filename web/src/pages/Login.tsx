import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { InstallAppButton } from "../InstallApp";

interface Config { google_client_id: string | null; dev_login: boolean; company_name: string }
declare global {
  interface Window {
    google?: { accounts: { id: {
      initialize: (o: { client_id: string; callback: (r: { credential: string }) => void }) => void;
      renderButton: (el: HTMLElement, o: Record<string, unknown>) => void;
    } } };
  }
}

export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [config, setConfig] = useState<Config | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const button = useRef<HTMLDivElement>(null);

  useEffect(() => { api<Config>("/api/config").then(setConfig).catch((e: Error) => setError(e.message)); }, []);

  useEffect(() => {
    if (!config?.google_client_id || !button.current) return;
    const start = () => {
      window.google!.accounts.id.initialize({
        client_id: config.google_client_id!,
        callback: async ({ credential }) => {
          try {
            await api("/api/auth/google", { body: { credential } });
            onSignedIn();
          } catch (e) {
            setError((e as Error).message);
          }
        },
      });
      window.google!.accounts.id.renderButton(button.current!, { theme: "outline", size: "large", shape: "pill", text: "signin_with", width: 300 });
    };
    if (window.google) return start();
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.onload = start;
    document.head.appendChild(script);
  }, [config, onSignedIn]);

  const devLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api("/api/auth/dev", { body: { email } });
      onSignedIn();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="login">
      <div className="card glass rise">
        <div className="brand-mark" style={{ width: 56, height: 56, fontSize: 24, borderRadius: 16, margin: "0 auto 14px" }}>Q</div>
        <h1 className="large-title" style={{ fontSize: 30 }}>QCaller Enterprise</h1>
        <p className="subtitle" style={{ fontSize: 16, margin: "6px 0 22px" }}>{config?.company_name || "Sales CRM"}: leads, calls and coaching in one place.</p>
        {config?.google_client_id
          ? <div ref={button} style={{ display: "flex", justifyContent: "center", minHeight: 44 }} />
          : config && !config.dev_login && <div className="note tone-wait">Google sign-in isn't set up on the server yet.</div>}
        {config?.dev_login && (
          <form onSubmit={devLogin} className="stack" style={{ marginTop: 18, textAlign: "left" }}>
            <div className="note tone-wait small">Local test sign-in (DEV_LOGIN is on). Never enable it on the live site.</div>
            <input className="input" type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} required />
            <button className="btn btn-primary wide">Sign in</button>
          </form>
        )}
        {error && <div className="note tone-bad" style={{ marginTop: 14 }}>{error}</div>}
        <InstallAppButton className="btn btn-glass install-login" />
        <p className="small muted" style={{ marginTop: 18 }}>Sales reps: sign in with the Google account the owner added, or just use QCaller on your phone.</p>
      </div>
    </div>
  );
}
