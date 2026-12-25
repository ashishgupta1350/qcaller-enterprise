import { describe, expect, it } from "vitest";
import {
  checkImport, endOfIstDay, formTag, guessColumns, istDay, maskPhone, noAnswerFollowUp, normalizePhone, overallScore, parseCsv,
  numberKey, startOfIstDay, priorityScore, todayReason, uploadDecision, type PriorityLead,
} from "../shared/domain";

const HOUR = 3_600_000;
const now = Date.parse("2026-12-07T06:30:00Z"); // 12:00 IST
const lead = (over: Partial<PriorityLead>): PriorityLead => ({
  stage: "new", created_at: now - HOUR, next_call_at: null, attempts: 0, last_call_at: null, buyer_potential: null, ...over,
});

describe("phones", () => {
  it("normalises Indian numbers in common formats", () => {
    expect(normalizePhone("98765 43210")).toBe("+919876543210");
    expect(normalizePhone("+91-98765-43210")).toBe("+919876543210");
    expect(normalizePhone("09876543210")).toBe("+919876543210");
    expect(normalizePhone("919876543210")).toBe("+919876543210");
    expect(normalizePhone("0091 98765 43210")).toBe("+919876543210");
  });
  it("rejects junk", () => {
    expect(normalizePhone("12345")).toBeNull();
    expect(normalizePhone("5876543210")).toBeNull();
    expect(normalizePhone("")).toBeNull();
  });
  it("keeps foreign numbers", () => expect(normalizePhone("+1 415 555 0100")).toBe("+14155550100"));
  it("masks all but the first two and last three digits", () => expect(maskPhone("+919876543210")).toBe("98XXXXX210"));
});

describe("lead form tags", () => {
  it("keeps the part after the last bar", () => {
    expect(formTag("Invert | App Development")).toBe("App Development");
    expect(formTag("Delhi NCR Ads Callback")).toBe("Delhi NCR Ads Callback");
    expect(formTag("  ")).toBeNull();
    expect(formTag(null)).toBeNull();
  });
});

describe("follow-up after no answer", () => {
  it("tries again in an hour three times, then the next morning at 10, then stops", () => {
    expect(noAnswerFollowUp(1, now)).toBe(now + HOUR);
    expect(noAnswerFollowUp(3, now)).toBe(now + HOUR);
    expect(noAnswerFollowUp(4, now)).toBe(startOfIstDay(now) + 34 * HOUR);
    expect(noAnswerFollowUp(6, now)).toBeNull();
  });
});

describe("upload policy", () => {
  it("follows the owner setting", () => {
    expect(uploadDecision("all", false)).toBe("upload");
    expect(uploadDecision("leads", true)).toBe("upload");
    expect(uploadDecision("leads", false)).toBe("skip");
    expect(uploadDecision("choose", true)).toBe("upload");
    expect(uploadDecision("choose", false)).toBe("ask");
  });
});

describe("today's calls", () => {
  it("includes never-called leads as new", () => expect(todayReason(lead({}), now)).toBe("new"));
  it("includes follow-ups due by end of today, not tomorrow", () => {
    expect(todayReason(lead({ next_call_at: now + 5 * HOUR, last_call_at: now - HOUR }), now)).toBe("followup");
    expect(todayReason(lead({ next_call_at: endOfIstDay(now) + HOUR, last_call_at: now - HOUR }), now)).toBeNull();
  });
  it("retries unanswered leads after the gap and stops after six tries", () => {
    expect(todayReason(lead({ attempts: 1, last_call_at: now - HOUR }), now)).toBeNull();
    expect(todayReason(lead({ attempts: 1, last_call_at: now - 3 * HOUR }), now)).toBe("retry");
    expect(todayReason(lead({ attempts: 6, last_call_at: now - 48 * HOUR }), now)).toBeNull();
  });
  it("drops booked and lost leads", () => {
    expect(todayReason(lead({ stage: "booked" }), now)).toBeNull();
    expect(todayReason(lead({ stage: "lost", next_call_at: now }), now)).toBeNull();
  });
  it("puts fresh new leads and overdue hot follow-ups first", () => {
    const fresh = priorityScore(lead({ created_at: now - 10 * 60_000 }), now);
    const stale = priorityScore(lead({ created_at: now - 48 * HOUR }), now);
    const retry = priorityScore(lead({ attempts: 2, last_call_at: now - 5 * HOUR }), now);
    const hot = priorityScore(lead({ stage: "negotiation", next_call_at: now - 6 * HOUR, last_call_at: now - 30 * HOUR, buyer_potential: 9 }), now);
    expect(fresh).toBeGreaterThan(stale);
    expect(stale).toBeGreaterThan(retry);
    expect(hot).toBeGreaterThan(retry);
  });
});

describe("IST days", () => {
  it("rolls over at IST midnight", () => {
    expect(istDay(Date.parse("2026-12-07T18:29:00Z"))).toBe("2026-12-07");
    expect(istDay(Date.parse("2026-12-07T18:31:00Z"))).toBe("2026-12-08");
  });
});

describe("scores", () => {
  it("averages criteria to 0-100", () => {
    expect(overallScore({ facts: 8, discovery: 6, objections: 7, next_step: 9 })).toBe(75);
    expect(overallScore({})).toBeNull();
  });
});

describe("import", () => {
  it("parses quoted CSV and guesses columns", () => {
    const rows = parseCsv('Customer Name,Mobile No,Project,Remarks\r\n"Gupta, Ashish",98765 43210,Clermont,"said ""call later"""\n,,,\nRavi,12,One City,\nSita,9876543210,,dup\n');
    expect(rows).toHaveLength(4);
    const map = guessColumns(rows[0]);
    expect(map).toMatchObject({ name: 0, phone: 1, project: 2, notes: 3 });
    const checks = checkImport(rows.slice(1), map);
    expect(checks[0]).toMatchObject({ ok: true, value: { name: "Gupta, Ashish", phone: "+919876543210", notes: 'said "call later"' } });
    expect(checks[1]).toMatchObject({ ok: false, reason: "No valid phone number" });
    expect(checks[2]).toMatchObject({ ok: false, reason: "Duplicate in this file" });
  });
});

describe("numberKey", () => {
  it("matches QCaller's key (SHA-256 hex of the E.164 number)", async () => {
    // Same value is pinned in QCaller's EnterpriseRulesTest.
    expect(await numberKey("+919812345210")).toBe("246a05fe2a42d323cba582b400ca38a9a200a69450772bc537779218f0171573");
  });
});
