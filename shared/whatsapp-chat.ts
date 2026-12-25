// Reads WhatsApp chats pasted as text: copied messages ("[22/12, 10:05 am] Asha: Hi") or an exported chat
// ("22/12/2026, 10:05 am - Asha: Hi"). Pure, so it is easy to test.

export interface ChatMessage {
  at: number;            // Unix ms; the time of pasting when the text has no times
  from: string;          // sender as WhatsApp shows it: a saved name or a number; "" when unknown
  text: string;
  untimed?: boolean;
}

export const MAX_CHAT_MESSAGES = 1500;
const MAX_MESSAGE_LENGTH = 4000;
const IST_OFFSET_MS = 330 * 60_000;
const DATE = String.raw`(\d{1,4})[\/.\-](\d{1,2})(?:[\/.\-](\d{2,4}))?`;
const TIME = String.raw`(\d{1,2})[:.](\d{2})(?:[:.]\d{2})?\s*([ap])?\.?\s*(?:m\b\.?)?`;
const COPIED = new RegExp(String.raw`^\[${DATE},?\s+${TIME}\]\s*([^:]{1,80}):\s?(.*)$`, "i");
const EXPORTED = new RegExp(String.raw`^${DATE},?\s+${TIME}\s+-\s+(?:([^:]{1,80}):\s?)?(.*)$`, "i");

interface RawMessage { date: [string, string, string | undefined]; hour: number; minute: number; from: string | null; text: string }

function readLine(line: string): RawMessage | null {
  const m = line.match(COPIED) || line.match(EXPORTED);
  if (!m) return null;
  let hour = Number(m[4]);
  const minute = Number(m[5]);
  const half = m[6]?.toLowerCase();
  if (half === "p" && hour < 12) hour += 12;
  if (half === "a" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return { date: [m[1], m[2], m[3]], hour, minute, from: m[7]?.trim() || null, text: m[8] };
}

/** WhatsApp writes dates the way the phone does. India uses day/month; month/day is used only when the chat proves it. */
function dateOrder(messages: RawMessage[]): "dmy" | "mdy" {
  const dayFirst = messages.some((m) => m.date[0].length <= 2 && Number(m.date[0]) > 12);
  const monthFirst = messages.some((m) => m.date[0].length <= 2 && Number(m.date[1]) > 12);
  return monthFirst && !dayFirst ? "mdy" : "dmy";
}

function timeOf(m: RawMessage, order: "dmy" | "mdy", now: number): number | null {
  const [a, b, c] = m.date;
  let year: number | undefined;
  let month: number;
  let day: number;
  if (a.length === 4) {
    [year, month, day] = [Number(a), Number(b), Number(c)];
  } else {
    [day, month] = order === "dmy" ? [Number(a), Number(b)] : [Number(b), Number(a)];
    if (c) year = c.length === 2 ? 2000 + Number(c) : Number(c);
  }
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
  const at = (y: number) => Date.UTC(y, month - 1, day, m.hour, m.minute) - IST_OFFSET_MS;
  if (year !== undefined) return at(year);
  const thisYear = new Date(now + IST_OFFSET_MS).getUTCFullYear();
  return at(thisYear) > now + 86_400_000 ? at(thisYear - 1) : at(thisYear);
}

export function parseWhatsAppChat(input: string, now: number): ChatMessage[] {
  const lines = input.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").replace(/[\u00a0\u202f]/g, " ").split(/\r?\n/);
  const messages: RawMessage[] = [];
  const before: string[] = []; // text above the first message, or all of it when nothing has a time
  for (const line of lines) {
    const message = readLine(line.trim());
    if (message) messages.push(message);
    else if (messages.length) messages[messages.length - 1].text += `\n${line}`;
    else before.push(line);
  }
  const clean = (text: string) => text.trim().slice(0, MAX_MESSAGE_LENGTH);
  const order = dateOrder(messages);
  const parsed: ChatMessage[] = [];
  const untimed = clean(before.join("\n"));
  if (untimed) parsed.push({ at: now, from: "", text: untimed, untimed: true });
  for (const m of messages) {
    const at = timeOf(m, order, now);
    const text = clean(m.text);
    // Lines without a sender are WhatsApp's own notices ("Messages are end-to-end encrypted").
    if (m.from && text && at !== null) parsed.push({ at, from: m.from, text });
  }
  return parsed;
}

const key = (m: ChatMessage) => JSON.stringify([m.untimed ? 0 : m.at, m.from, m.text]);

/** Adds a new paste to the saved chat. Messages in both are kept once, so pasting the whole chat again is safe. */
export function mergeChat(saved: ChatMessage[], pasted: ChatMessage[]): { messages: ChatMessage[]; added: number } {
  const left = new Map<string, number>();
  for (const m of saved) left.set(key(m), (left.get(key(m)) ?? 0) + 1);
  const fresh = pasted.filter((m) => {
    const count = left.get(key(m)) ?? 0;
    if (count) left.set(key(m), count - 1);
    return !count;
  });
  const messages = [...saved, ...fresh].sort((a, b) => a.at - b.at).slice(-MAX_CHAT_MESSAGES);
  return { messages, added: fresh.length };
}
