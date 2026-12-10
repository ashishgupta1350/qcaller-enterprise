import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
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
  openMcubeCall: (id: string) => void;
  callsRevision: number;
  bumpCalls: () => void;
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

const MCUBE_STATUS: Record<string, [string, string]> = {
  queued: ["Queued", "tone-info"],
  downloading: ["Downloading", "tone-info"],
  transcribing: ["Transcribing", "tone-ai"],
  analysing: ["Analysing", "tone-ai"],
  done: ["Done", "tone-ok"],
  failed: ["Failed", "tone-bad"],
  no_recording: ["No recording", "tone-neutral"],
};
export function McubeCallStatus({ status }: { status: string }) {
  const [label, tone] = MCUBE_STATUS[status] || [status, "tone-neutral"];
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
  return createPortal(
    <>
      <div className="modal-dim" onClick={onClose} />
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        <div className="stack">{children}</div>
        {foot && <div className="foot">{foot}</div>}
      </div>
    </>,
    document.body,
  );
}

export function Drawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  useEscape(() => { if (!document.querySelector(".modal")) onClose(); });
  return createPortal(
    <>
      <div className="drawer-dim" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true">
        <div className="row drawer-close">
          <button className="round btn-glass" onClick={onClose} aria-label="Close"><X size={20} /></button>
        </div>
        {children}
      </aside>
    </>,
    document.body,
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

/** Country codes offered for lead phones: India first, then where NRI buyers usually are. */
const COUNTRY_CODES: [string, string][] = [
  ["+91", "India"], ["+971", "UAE"], ["+1", "USA / Canada"], ["+44", "UK"], ["+61", "Australia"], ["+65", "Singapore"],
  ["+966", "Saudi Arabia"], ["+974", "Qatar"], ["+965", "Kuwait"], ["+968", "Oman"], ["+973", "Bahrain"], ["+64", "New Zealand"],
  ["+49", "Germany"], ["+353", "Ireland"], ["+60", "Malaysia"], ["+852", "Hong Kong"], ["+977", "Nepal"], ["+27", "South Africa"],
];
const CODES_LONGEST_FIRST = COUNTRY_CODES.map(([c]) => c).sort((a, b) => b.length - a.length);

/** Splits "+919812345210" into "+91" and "9812345210". Anything without a known code stays as the number, with +91. */
function splitPhone(value: string): { code: string; number: string } {
  const v = value.trim().replace(/^00/, "+");
  if (!v.startsWith("+")) return { code: "+91", number: v };
  const compact = "+" + v.slice(1).replace(/\D/g, "");
  const code = CODES_LONGEST_FIRST.find((c) => compact.startsWith(c));
  return code ? { code, number: compact.slice(code.length) } : { code: "+91", number: v };
}

/**
 * Phone with a separate country code (default +91). Calls onChange with the full number ("+919812345210"),
 * or "" while the number is empty. Pasting "+91 98123 45210" or "09812345210" into the number works too.
 */
export function PhoneInput({ value, onChange, autoFocus }: { value: string; onChange: (full: string) => void; autoFocus?: boolean }) {
  const [code, setCode] = useState(() => splitPhone(value).code);
  const [number, setNumber] = useState(() => splitPhone(value).number);
  const emit = (c: string, n: string) => {
    let digits = n.replace(/\D/g, "");
    if (c === "+91" && digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    onChange(digits ? c + digits : "");
  };
  const typeNumber = (raw: string) => {
    if (/^\s*(\+|00)/.test(raw)) {
      const split = splitPhone(raw);
      setCode(split.code);
      setNumber(split.number);
      emit(split.code, split.number);
      return;
    }
    setNumber(raw);
    emit(code, raw);
  };
  const digits = number.replace(/\D/g, "").replace(/^0(?=\d{10}$)/, "");
  const hint = code === "+91" && digits.length > 0 && digits.length !== 10 ? "Indian mobile numbers have 10 digits." : null;
  return (
    <>
      <div className="phone-input">
        <select className="input" aria-label="Country code" value={code} onChange={(e) => { setCode(e.target.value); emit(e.target.value, number); }}>
          {COUNTRY_CODES.map(([c, name]) => <option key={c} value={c}>{c} {name}</option>)}
        </select>
        <input className="input" aria-label="Phone number" value={number} onChange={(e) => typeNumber(e.target.value)}
          placeholder={code === "+91" ? "98XXXXXXXX" : "Phone number"} inputMode="tel" autoComplete="tel-national" autoFocus={autoFocus} />
      </div>
      {hint && <div className="tiny muted" style={{ marginTop: 4 }}>{hint}</div>}
    </>
  );
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className={`switch${on ? " on" : ""}`} onClick={() => onChange(!on)} />;
}
