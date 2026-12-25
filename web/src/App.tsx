import { useCallback, useEffect, useMemo, useState } from "react";
import { BarChart3, Building2, FileSpreadsheet, Home, ListChecks, LogOut, Menu, Phone, Settings as SettingsIcon, UserCheck, Users, UserRound } from "lucide-react";
import { api, type Me } from "./api";
import { AppCtx, type Ctx } from "./ui";
import { Login } from "./pages/Login";
import { Dashboard } from "./pages/Dashboard";
import { Leads } from "./pages/Leads";
import { Import } from "./pages/Import";
import { LeadDrawer } from "./pages/LeadDetail";
import { Calls, CallDrawer } from "./pages/Calls";
import { McubeCallDrawer } from "./pages/McubeCalls";
import { Projects, ProjectPage } from "./pages/Projects";
import { Team } from "./pages/Team";
import { Reports } from "./pages/Reports";
import { AgentSummary } from "./pages/AgentSummary";
import { ActionTracker } from "./pages/ActionTracker";
import { SalesSheet } from "./pages/SalesSheet";
import { Settings } from "./pages/Settings";

const useHash = () => {
  const [hash, setHash] = useState(() => location.hash.slice(1) || "/");
  useEffect(() => {
    const on = () => setHash(location.hash.slice(1) || "/");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash;
};

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [toastMsg, setToastMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const [lead, setLead] = useState<string | null>(null);
  const [call, setCall] = useState<string | null>(null);
  const [mcubeCall, setMcubeCall] = useState<string | null>(null);
  const [callsRevision, setCallsRevision] = useState(0);
  const [more, setMore] = useState(false);
  const hash = useHash();

  const page = hash.split("?")[0];
  useEffect(() => { window.scrollTo(0, 0); }, [page]); // Every page opens at its top.

  const loadMe = useCallback(async () => {
    try {
      setMe(await api<Me>("/api/me"));
    } catch {
      setMe(null); // not signed in (or the server is unreachable): show the sign-in screen
    }
  }, []);
  useEffect(() => { loadMe(); }, [loadMe]);

  const toast = useCallback((text: string, bad = false) => {
    setToastMsg({ text, bad });
    window.setTimeout(() => setToastMsg((t) => (t?.text === text ? null : t)), 3800);
  }, []);

  const ctx = useMemo<Ctx | null>(() => {
    if (!me) return null;
    const labels = Object.fromEntries(me.settings.stages.map((s) => [s.id, s.label]));
    return {
      me,
      isOwner: me.user.role === "owner",
      isLeader: me.user.role !== "rep",
      stageLabel: (id) => labels[id] || id,
      toast,
      go: (h) => { location.hash = h; },
      openLead: (id) => { setCall(null); setMcubeCall(null); setLead(id); },
      openCall: (id) => { setMcubeCall(null); setCall(id); },
      openMcubeCall: (id) => { setCall(null); setMcubeCall(id); },
      callsRevision,
      bumpCalls: () => setCallsRevision((revision) => revision + 1),
      reloadMe: loadMe,
    };
  }, [me, toast, loadMe, callsRevision]);

  if (me === undefined) return <div className="backdrop"><i className="b1" /><i className="b2" /><i className="b3" /><i className="b4" /></div>;
  if (!me || !ctx) return <><Backdrop /><Login onSignedIn={loadMe} /></>;

  const nav = [
    { h: "/", label: "Home", icon: Home },
    { h: "/leads", label: "Leads", icon: UserRound },
    { h: "/calls", label: "Calls", icon: Phone },
    ...(ctx.isLeader ? [
      { h: "/agents", label: "Agent summary", icon: UserCheck },
      { h: "/actions", label: "Next steps", icon: ListChecks },
      { h: "/sales-sheet", label: "Daily sheet", icon: FileSpreadsheet },
    ] : []),
    { h: "/projects", label: "Projects", icon: Building2 },
    { h: "/reports", label: "Reports", icon: BarChart3 },
    ...(ctx.isOwner ? [{ h: "/team", label: "Team", icon: Users }, { h: "/settings", label: "Settings", icon: SettingsIcon }] : []),
  ];
  const path = page;
  const section = "/" + (path.split("/")[1] || "");
  const projectMatch = path.match(/^\/projects\/([\w-]+)/);

  const signOut = async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => null);
    setMe(null);
  };

  return (
    <AppCtx.Provider value={ctx}>
      <Backdrop />
      <div className="shell">
        <nav className="side" aria-label="Main">
          <div className="side-in glass">
            <div className="brand">
              <div className="brand-mark">Q</div>
              <div><b>{me.company?.name || "QCaller"}</b><span>QCaller Enterprise</span></div>
            </div>
            {nav.map((n) => (
              <button key={n.h} className={`nav${section === n.h ? " on" : ""}`} onClick={() => ctx.go(n.h)}>
                <n.icon /> {n.label}
              </button>
            ))}
            <div className="side-foot">
              <div><b>{me.user.name}</b><br />{me.user.role === "owner" ? "Owner" : me.user.role === "manager" ? "Manager" : "Sales rep"}</div>
              <button className="nav" onClick={signOut} style={{ padding: "8px 4px" }}><LogOut /> Sign out</button>
            </div>
          </div>
        </nav>
        <main className="main">
          <div className="page">
            {section === "/" && <Dashboard />}
            {path === "/leads" && <Leads />}
            {path === "/leads/import" && <Import />}
            {section === "/calls" && <Calls tab={path === "/calls/mcube" ? "mcube" : "qcaller"} />}
            {section === "/agents" && ctx.isLeader && <AgentSummary />}
            {section === "/actions" && ctx.isLeader && <ActionTracker />}
            {section === "/sales-sheet" && ctx.isLeader && <SalesSheet />}
            {section === "/projects" && (projectMatch ? <ProjectPage id={projectMatch[1]} /> : <Projects />)}
            {section === "/team" && ctx.isOwner && <Team />}
            {section === "/reports" && <Reports />}
            {section === "/settings" && ctx.isOwner && <Settings />}
          </div>
        </main>
      </div>
      <nav className="mtabs glass" aria-label="Main">
        {nav.slice(0, 3).map((n) => (
          <button key={n.h} className={`tab${section === n.h ? " on" : ""}`} onClick={() => ctx.go(n.h)}><n.icon />{n.label}</button>
        ))}
        <button className={`tab${nav.slice(3).some((n) => n.h === section) ? " on" : ""}`} onClick={() => setMore(true)}><Menu />More</button>
      </nav>
      {more && (
        <>
          <div className="modal-dim" onClick={() => setMore(false)} />
          <div className="sheet rise" style={{ position: "fixed", zIndex: 61, background: "#fafbfc" }}>
            <div className="grabber" />
            {nav.slice(3).map((n) => (
              <button key={n.h} className={`sheet-row nav${section === n.h ? " on" : ""}`} onClick={() => { setMore(false); ctx.go(n.h); }}><n.icon /> {n.label}</button>
            ))}
            <button className="sheet-row nav" onClick={() => { setMore(false); signOut(); }}><LogOut /> Sign out ({me.user.name})</button>
          </div>
        </>
      )}
      {lead && <LeadDrawer id={lead} onClose={() => setLead(null)} />}
      {call && <CallDrawer key={call} id={call} onClose={() => setCall(null)} onDeleted={() => {
        setCall((current) => current === call ? null : current);
        setCallsRevision((revision) => revision + 1);
      }} />}
      {mcubeCall && <McubeCallDrawer key={mcubeCall} id={mcubeCall} onClose={() => setMcubeCall(null)} />}
      {toastMsg && <div className={`toast-fixed${toastMsg.bad ? " bad" : ""}`} role="status">{toastMsg.text}</div>}
    </AppCtx.Provider>
  );
}

function Backdrop() {
  return <div className="backdrop" aria-hidden="true"><i className="b1" /><i className="b2" /><i className="b3" /><i className="b4" /></div>;
}

