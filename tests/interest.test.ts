import { describe, expect, it, vi } from "vitest";
import { classifyStoredCall, groundedStage, parseCallInterest } from "../worker/src/ai/interest";
import * as gemini from "../worker/src/ai/gemini";
import type { Env } from "../worker/src/env";

const startedAt = Date.parse("2026-09-28T12:00:00+05:30");
const lines = [
  { speaker: "Customer", text: "मैं यह प्लॉट बुक करना चाहता हूँ।" },
  { speaker: "Customer", text: "Tuesday at 3 works for our visit." },
  { speaker: "Rep", text: "I can meet you at the site Tuesday at 3." },
];
const purchase = { bucket: "buying", reason: "The buyer asks to reserve the plot.", customer_quote: "यह प्लॉट बुक करना चाहता हूँ" };
const visit = { bucket: "agreed", reason: "Both speakers confirmed a Tuesday visit.", customer_quote: lines[1]!.text, rep_quote: lines[2]!.text, visit_date: "2026-09-29" };

describe("buyer interest evidence", () => {
  it("accepts an original-language purchase signal and a separately confirmed visit", () => {
    const interest = parseCallInterest({ purchase, visit }, lines, startedAt);
    expect(interest.purchase?.bucket).toBe("buying");
    expect(interest.visit?.bucket).toBe("agreed");
    expect(groundedStage("visit_booked", interest)).toBe("visit_booked");
  });

  it("rejects invented buyer quotes and a rep's proposal presented as a customer quote", () => {
    expect(parseCallInterest({ purchase: { ...purchase, customer_quote: "Book a flat today" } }, lines, startedAt).purchase).toBeUndefined();
    expect(parseCallInterest({ visit: { ...visit, bucket: "requested", customer_quote: lines[2]!.text } }, lines, startedAt).visit).toBeUndefined();
  });

  it("keeps a proposed visit separate from a booking", () => {
    const interest = parseCallInterest({ visit: { ...visit, bucket: "planned" } }, lines, startedAt);
    expect(interest.visit?.bucket).toBe("planned");
    expect(groundedStage("visit_booked", interest)).toBe("interested");
  });

  it("requires corroboration and a real date at or after the call date", () => {
    for (const variant of [{ rep_quote: lines[1]!.text }, { visit_date: "2026-09-27" }, { visit_date: "2026-09-31" }]) {
      const interest = parseCallInterest({ visit: { ...visit, ...variant } }, lines, startedAt);
      expect(interest.visit).toBeUndefined();
      expect(groundedStage("visit_booked", interest)).toBeUndefined();
    }
  });

  it("backfills an unwrapped Gemini result and keeps the saved analysis", async () => {
    const original = JSON.stringify({ summary: "Existing call summary", buyer_potential: 7 });
    const result = { transcript: JSON.stringify(lines), analysis: original, started_at: startedAt, project_name: "Project A" };
    const write = vi.fn(async () => ({}));
    const bindWrite = vi.fn(() => ({ run: write }));
    const prepare = vi.fn()
      .mockReturnValueOnce({ bind: () => ({ first: async () => result }) })
      .mockReturnValueOnce({ bind: bindWrite });
    const generated = vi.spyOn(gemini, "generateJson").mockResolvedValue({ purchase, visit });
    try {
      await classifyStoredCall({ DB: { prepare } } as unknown as Env, "call-example");
      expect(write).toHaveBeenCalledOnce();
      const [saved, , callId, previous] = bindWrite.mock.calls[0] as unknown as [string, number, string, string];
      expect(callId).toBe("call-example");
      expect(previous).toBe(original);
      expect(JSON.parse(saved)).toMatchObject({ summary: "Existing call summary", buyer_potential: 7,
        interest: { purchase: { bucket: "buying" }, visit: { bucket: "agreed" } } });
    } finally {
      generated.mockRestore();
    }
  });
});
