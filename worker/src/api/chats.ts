// WhatsApp chats pasted into a lead: merged into one growing conversation and analysed by AI.
import { maskPhone, normalizePhone, type CallAnalysis } from "../../../shared/domain";
import { mergeChat, parseWhatsAppChat, type ChatMessage } from "../../../shared/whatsapp-chat";
import { analyzeTranscript, loadCallContext } from "../ai/pipeline";
import type { Env, User } from "../env";
import { HttpError, newId, parseJson, str } from "../http";
import { enqueue } from "../jobs";
import { addEvent, getLead } from "./leads";

const MAX_PASTE = 400_000;
const MAX_STORED = 1_000_000;     // a D1 row holds 2 MB
const MAX_ANALYSED = 80_000;      // characters of the latest messages sent to the AI

interface ChatRow {
  id: string; company_id: string; lead_id: string; user_id: string; messages: string; message_count: number; last_message_at: number;
  status: string; summary: string | null; analysis: string | null; error: string | null; created_at: number; updated_at: number;
}

export async function chatView(env: Env, leadId: string) {
  const row = await env.DB.prepare("SELECT * FROM chats WHERE lead_id = ?").bind(leadId).first<ChatRow>();
  if (!row) return null;
  return {
    status: row.status, message_count: row.message_count, last_message_at: row.last_message_at, updated_at: row.updated_at,
    summary: row.summary, analysis: parseJson<CallAnalysis | null>(row.analysis, null), error: row.error,
  };
}

/** Adds pasted text to the lead's chat and queues the analysis. Pasting the same messages again changes nothing. */
export async function saveChat(env: Env, user: User, leadId: string, input: Record<string, unknown>) {
  const lead = await getLead(env, user, leadId);
  const text = typeof input.text === "string" ? input.text : "";
  if (!text.trim()) throw new HttpError(400, "Paste the WhatsApp chat first.");
  if (text.length > MAX_PASTE) throw new HttpError(413, "This chat is too long. Paste the latest part of it.");
  const now = Date.now();
  const pasted = parseWhatsAppChat(text, now);
  if (!pasted.length) throw new HttpError(400, "No messages were found in this text.");
  // Two phones could paste at once, so the update only applies to the version that was read.
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await env.DB.prepare("SELECT * FROM chats WHERE lead_id = ?").bind(lead.id).first<ChatRow>();
    const { messages, added } = mergeChat(parseJson<ChatMessage[]>(row?.messages, []), pasted);
    if (row && !added && row.status !== "failed") return { added: 0, chat: await chatView(env, lead.id) };
    while (messages.length > 1 && JSON.stringify(messages).length > MAX_STORED) messages.splice(0, Math.ceil(messages.length / 10));
    const id = row?.id ?? newId("ch");
    const values = [user.id, JSON.stringify(messages), messages.length, messages[messages.length - 1].at];
    const saved = row
      ? await env.DB.prepare(`UPDATE chats SET user_id = ?, messages = ?, message_count = ?, last_message_at = ?, status = 'queued', error = NULL, updated_at = ?
          WHERE id = ? AND messages = ?`).bind(...values, now, id, row.messages).run()
      : await env.DB.prepare(`INSERT OR IGNORE INTO chats (user_id, messages, message_count, last_message_at, status, created_at, updated_at, id, company_id, lead_id)
          VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`).bind(...values, now, now, id, user.company_id, lead.id).run();
    if (!saved.meta.changes) continue;
    if (added) await addEvent(env, lead, user.id, "chat", { added, total: messages.length });
    await env.DB.prepare("UPDATE leads SET updated_at = ? WHERE id = ?").bind(now, lead.id).run();
    await enqueue(env, user.company_id, "analyse_chat", id, true);
    return { added, chat: await chatView(env, lead.id) };
  }
  throw new HttpError(409, "Someone else just updated this chat. Try again.");
}

/** Background job: analyses the whole chat together with what earlier calls showed. */
export async function analyseChat(env: Env, chatId: string): Promise<void> {
  const chat = await env.DB.prepare("SELECT * FROM chats WHERE id = ?").bind(chatId).first<ChatRow>();
  if (!chat) return;
  const all = parseJson<ChatMessage[]>(chat.messages, []);
  if (!all.length) return;
  let size = 0;
  const messages = [...all].reverse().filter((m) => (size += m.text.length + 30) <= MAX_ANALYSED).reverse();
  const { lead, project, playbook } = await loadCallContext(env, chat.lead_id, null);
  const calls = await env.DB.prepare(
    "SELECT started_at, summary FROM calls WHERE lead_id = ? AND status = 'ready' AND summary IS NOT NULL ORDER BY started_at DESC LIMIT 5",
  ).bind(chat.lead_id).all<{ started_at: number; summary: string }>();

  const labels = new Map<string, string>();
  for (const m of messages) if (m.from && !labels.has(m.from)) labels.set(m.from, `S${labels.size + 1}`);
  const names = [...labels].map(([name, label]) => {
    const phone = normalizePhone(name);
    return `${label} = ${phone ? maskPhone(phone) : name}`;
  });
  const last = messages[messages.length - 1];
  const now = Date.now();
  const { analysis, salesCall, followup } = await analyzeTranscript(env, {
    medium: "chat",
    startedAt: last.at,
    direction: "in",
    durationSec: 0,
    rawLines: messages.map((m) => ({ sec: 0, speaker: labels.get(m.from) ?? "", text: m.text, at: m.untimed ? undefined : m.at })),
    lead, project, playbook, now,
    extraContext: [
      names.length ? `Senders: ${names.join("; ")}.` : "The text was pasted without sender names.",
      calls.results.length ? `EARLIER CALLS WITH THIS LEAD (newest first, for context):\n${calls.results.map((c) => `- ${new Date(c.started_at).toISOString().slice(0, 10)}: ${c.summary}`).join("\n")}` : "",
    ].filter(Boolean).join("\n"),
  });

  // Skip a result for a chat that grew meanwhile: its own job is queued.
  const done = await env.DB.prepare("UPDATE chats SET status = 'ready', summary = ?, analysis = ?, error = NULL, updated_at = ? WHERE id = ? AND messages = ?")
    .bind(analysis.summary, JSON.stringify(analysis), now, chat.id, chat.messages).run();
  if (!done.meta.changes || !salesCall) return;
  // The rep's own entries are never overwritten.
  await env.DB.prepare(
    `UPDATE leads SET buyer_potential = ?,
       budget = COALESCE(NULLIF(TRIM(budget), ''), ?), configuration = COALESCE(NULLIF(TRIM(configuration), ''), ?),
       purpose = COALESCE(NULLIF(TRIM(purpose), ''), ?), updated_at = ? WHERE id = ?`,
  ).bind(analysis.buyer_potential, str(analysis.needs.budget, 120), str(analysis.needs.configuration, 120), str(analysis.needs.purpose, 120), now, chat.lead_id).run();
  if (followup) {
    await env.DB.prepare(
      `UPDATE leads SET next_call_at = ?, next_call_reason = ? WHERE id = ? AND next_call_at IS NULL AND stage NOT IN ('booked', 'lost')
         AND NOT EXISTS (SELECT 1 FROM lead_events e WHERE e.lead_id = leads.id AND e.user_id IS NOT NULL AND e.kind = 'followup' AND e.created_at >= ?)`,
    ).bind(followup.at, followup.reason, chat.lead_id, last.at).run();
  }
}
