import { PURCHASE_INTEREST, VISIT_INTEREST, type CallInterest, type LeadInterest } from "../../shared/domain";
import { fmtDateTime } from "./api";

export function InterestBadges({ interest }: { interest?: CallInterest }) {
  if (!interest?.purchase && !interest?.visit) return null;
  return <div className="row interest-badges">
    {interest.purchase && <span className={`chip ${interest.purchase.bucket === "declined" ? "tone-wait" : "tone-info"}`}>{PURCHASE_INTEREST[interest.purchase.bucket]}</span>}
    {interest.visit && <span className={`chip ${interest.visit.bucket === "agreed" ? "tone-ok" : "tone-wait"}`}>{VISIT_INTEREST[interest.visit.bucket]}</span>}
  </div>;
}

export function InterestDetails({ interest }: { interest?: CallInterest | LeadInterest }) {
  const purchase = interest?.purchase;
  const visit = interest?.visit;
  if (!purchase && !visit) return null;
  return <dl className="interest-evidence">
    {purchase && <div><dt>{PURCHASE_INTEREST[purchase.bucket]}</dt>
      <dd>{purchase.reason} <SignalTime signal={purchase} /></dd></div>}
    {visit && <div><dt>{VISIT_INTEREST[visit.bucket]}</dt>
      <dd>{visit.reason} <SignalTime signal={visit} /></dd></div>}
  </dl>;
}

function SignalTime({ signal }: { signal: LeadInterest["purchase"] | LeadInterest["visit"] }) {
  if (signal?.recorded_at) return <span className="muted">· Rep entry, {fmtDateTime(signal.recorded_at)}</span>;
  if (signal?.call_at != null) return <span className="muted">· Call on {fmtDateTime(signal.call_at)}</span>;
  return null;
}
