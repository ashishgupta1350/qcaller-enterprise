import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { api, type Me } from "./api";

// ---------- app context ----------
export interface Ctx {
  me: Me;
  isOwner: boolean;
  isLeader: boolean;
  stageLabel: (id: string) => string;
  toast: (message: string, bad?: boolean) => void;
  go: (hash: string) => void;
  openLead: (id: string) => void;
  openCall: (id: string) => void;
  reloadMe: () => Promise<void>;
}
export const AppCtx = createContext<Ctx>(null as unknown as Ctx);
export const useApp = () => useContext(AppCtx);

/** Loads data from the API; `reload()` fetches again. */
export function useLoad<T>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    setError(null);
    api<T>(path).then((d) => live && setData(d)).catch((e: Error) => live && setError(e.message));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, tick, ...deps]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, reload, setData };
}

/** Runs an action with a busy flag and shows errors as a toast. */
export function useAction() {
  const { toast } = useApp();
  const [busy, setBusy] = useState(false);
  const run = useCallback(async <T,>(fn: () => Promise<T>, done?: string): Promise<T | undefined> => {
    setBusy(true);
    try {
      const result = await fn();
      if (done) toast(done);
      return result;
    } catch (error) {
      toast((error as Error).message, true);
      return undefined;
    } finally {
      setBusy(false);
    }
  }, [toast]);
  return { busy, run };
}

// ---------- small components ----------
export function StageChip({ id }: { id: string }) {
  const { stageLabel } = useApp();
  return <span className={`stage st-${id}`}><i />{stageLabel(id)}</span>;
}

export function Score({ value, learning }: { value: number | null | undefined; learning?: boolean }) {
  if (value == null) return <span className="score none">{learning ? "Learning" : "–"}</span>;
  return <span className={`score ${value >= 75 ? "hi" : value >= 55 ? "mid" : "lo"}`}>{value}</span>;
}

const CALL_STATUS: Record<string, [string, string]> = {
  metadata: ["Waiting for audio", "tone-neutral"], uploaded: ["Queued", "tone-info"], transcribing: ["Transcribing", "tone-ai"],
  analysing: ["Analysing", "tone-ai"], ready: ["Ready", "tone-ok"], failed: ["Failed", "tone-bad"], no_recording: ["No recording", "tone-neutral"],
};
export function CallStatus({ status }: { status: string }) {
  const [label, tone] = CALL_STATUS[status] || [status, "tone-neutral"];
  return <span className={`chip ${tone}`}>{label}</span>;
}

export const REASON: Record<string, [string, string]> = { new: ["New", "tone-accent"], followup: ["Follow-up", "tone-wait"], retry: ["Retry", "tone-info"] };

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><b>{title}</b>{children}</div>;
}

export function Loading({ error }: { error?: string | null }) {
  return error ? <div className="note tone-bad">{error}</div> : <div className="empty">Loading…</div>;
}

export function Modal({ title, onClose, children, foot }: { title: string; onClose: () => void; children: ReactNode; foot?: ReactNode }) {
  useEscape(onClose);
  return (
    <>
      <div className="modal-dim" onClick={onClose} />
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        <div className="stack">{children}</div>
        {foot && <div className="foot">{foot}</div>}
      </div>
    </>
  );
}

export function Drawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  useEscape(onClose);
  return (
    <>
      <div className="drawer-dim" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true">
        <div className="row" style={{ justifyContent: "flex-end", marginBottom: -36 }}>
          <button className="round btn-glass" onClick={onClose} aria-label="Close"><X size={20} /></button>
        </div>
        {children}
      </aside>
    </>
  );
}

function useEscape(fn: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && fn();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fn]);
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="field"><label>{label}</label>{children}</div>;
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className={`switch${on ? " on" : ""}`} onClick={() => onChange(!on)} />;
}
