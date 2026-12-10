// Gemini calls for the server pipeline. Lessons carried over from QCaller's on-phone transcriber
// (CallTranscriber.kt / GeminiTranscriber.kt, benchmarked 2026-12-07 on Hindi/Hinglish calls):
//  - gemini-3.5-transcribe is fastest and most complete (4-7 s for a 2.5-minute call, Devanagari).
//  - gemini-3.1-flash-lite is the fast fallback; gemini-3.6-flash for audio was slow and romanised Hindi.
//  - A stalled request must time out in proportion to the audio, not after minutes.
import type { Env } from "../env";

const BASE = "https://generativelanguage.googleapis.com";
export const MODELS = {
  transcribe: "models/gemini-3.5-transcribe",
  transcribeFallback: ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
  analysis: ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
  playbook: ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
};

// Short per-isolate cooldown when a model returns 429/503 so batch jobs skip straight to a healthy fallback.
const modelCooldownUntil = new Map<string, number>();
const COOLDOWN_MS = 60_000;

function orderedModels(models: string[]): string[] {
  if (models.length <= 1) return models;
  const now = Date.now();
  const ready = models.filter((m) => (modelCooldownUntil.get(m) ?? 0) <= now);
  const cooling = models.filter((m) => (modelCooldownUntil.get(m) ?? 0) > now);
  return [...ready, ...cooling];
}

function noteModelError(model: string, error: unknown) {
  if (error instanceof GeminiError && error.retryable && /HTTP (429|503)/.test(error.message)) {
    modelCooldownUntil.set(model, Date.now() + COOLDOWN_MS);
  }
}

export class GeminiError extends Error {
  constructor(message: string, public retryable: boolean) {
    super(message);
  }
}

function key(env: Env): string {
  if (!env.GEMINI_API_KEY) throw new GeminiError("GEMINI_API_KEY is not set on the server.", false);
  return env.GEMINI_API_KEY;
}

async function call(env: Env, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers: { "x-goog-api-key": key(env), ...(init.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new GeminiError(`Gemini request failed: ${(error as Error).name}`, true);
  }
  if (!response.ok) {
    const text = (await response.text()).slice(0, 300);
    const retryable = response.status === 429 || response.status >= 500;
    throw new GeminiError(`Gemini HTTP ${response.status}: ${text}`, retryable);
  }
  return response;
}

// ---------- Files API (audio streams from KV without passing through Worker CPU) ----------

export interface GeminiFile { name: string; uri: string; mimeType: string }

export async function uploadAudio(env: Env, stream: ReadableStream, bytes: number, mime: string): Promise<GeminiFile> {
  const start = await call(env, `${BASE}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes), "X-Goog-Upload-Header-Content-Type": mime,
      "content-type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: "QCaller Enterprise call" } }),
  }, 30_000);
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new GeminiError("Gemini gave no upload URL.", true);
  const done = await call(env, uploadUrl, {
    method: "POST",
    headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize", "content-length": String(bytes), "content-type": mime },
    body: stream,
    // @ts-expect-error duplex is required by fetch for streamed bodies in some runtimes
    duplex: "half",
  }, 300_000);
  let file = ((await done.json()) as { file: GeminiFile & { state?: string } }).file;
  for (let i = 0; i < 30 && file.state === "PROCESSING"; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    file = (await (await call(env, `${BASE}/v1beta/${file.name}`, {}, 15_000)).json()) as GeminiFile & { state?: string };
  }
  if (file.state && file.state !== "ACTIVE") throw new GeminiError(`Gemini could not read the audio (${file.state}).`, false);
  return { name: file.name, uri: file.uri, mimeType: mime };
}

export async function deleteFile(env: Env, name: string): Promise<void> {
  try {
    await call(env, `${BASE}/v1beta/${name}`, { method: "DELETE" }, 10_000);
  } catch {
    // Files expire on their own after 48 hours.
  }
}

// ---------- Transcription ----------

export interface RawLine { sec: number; speaker: string; text: string }
interface WordInfo { type?: string; text?: string; start_offset?: string; speaker?: string }
interface InteractionResponse {
  status?: string;
  steps?: { type?: string; content?: { type?: string; text?: string; annotations?: WordInfo[] }[] }[];
}

const seconds = (offset?: string) => (offset ? Number.parseFloat(offset) || 0 : 0);

/** Turns word-level speaker annotations into speaker turns; falls back to one block of text. */
export function linesFromInteraction(response: InteractionResponse): RawLine[] {
  const blocks = (response.steps || []).filter((s) => !s.type || s.type === "model_output").flatMap((s) => s.content || []);
  const words = blocks.flatMap((b) => (b.annotations || []).filter((a) => a.type === "word_info" && a.text));
  if (words.length && words.some((w) => w.speaker)) {
    // Gemini labels voices "spk:0", "spk:1", ...; rename them S1, S2, ... in order of first appearance.
    const names = new Map<string, string>();
    const label = (raw?: string) => {
      const k = raw || "?";
      if (!names.has(k)) names.set(k, `S${names.size + 1}`);
      return names.get(k)!;
    };
    const lines: RawLine[] = [];
    for (const word of words) {
      const speaker = label(word.speaker);
      const last = lines[lines.length - 1];
      if (last && last.speaker === speaker) last.text += " " + word.text;
      else lines.push({ sec: Math.round(seconds(word.start_offset)), speaker, text: word.text! });
    }
    return lines;
  }
  const text = blocks.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n").trim();
  return text ? [{ sec: 0, speaker: "", text }] : [];
}

/** Language preference for gemini-3.5-transcribe. Defaults to ["hi-IN"] so calls opening in English don't lock onto English and drop Hindi. */
export function transcribeLanguageCodes(env: Env): string[] | undefined {
  const raw = env.TRANSCRIBE_LANGUAGES?.trim();
  if (!raw) return ["hi-IN"];
  if (raw.toLowerCase() === "auto") return undefined;
  const codes = raw.split(",").map((c) => c.trim()).filter(Boolean);
  return codes.length ? codes : undefined;
}

/** Gemini Transcribe with speaker labels (diarization allows 30 minutes), then Flash-Lite as fallback. */
export async function transcribe(env: Env, file: GeminiFile, durationSec: number): Promise<{ lines: RawLine[]; model: string }> {
  const timeout = Math.min(300_000, 30_000 + durationSec * 250);
  const diarize = durationSec <= 1_800;
  const languageCodes = transcribeLanguageCodes(env);
  try {
    const response = await call(env, `${BASE}/v1beta/interactions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: env.TRANSCRIBE_MODEL || MODELS.transcribe,
        input: [{ type: "audio", uri: file.uri, mime_type: file.mimeType }],
        generation_config: {
          transcription_config: {
            ...(languageCodes ? { language_codes: languageCodes } : {}),
            mode: diarize ? { type: "verbatim", diarization_mode: "speaker" } : "verbatim",
          },
        },
        store: false,
      }),
    }, timeout);
    const parsed = (await response.json()) as InteractionResponse;
    if (parsed.status && parsed.status !== "completed") throw new GeminiError(`Transcribe returned ${parsed.status}`, true);
    const lines = linesFromInteraction(parsed);
    if (lines.length) return { lines, model: env.TRANSCRIBE_MODEL || MODELS.transcribe };
    throw new GeminiError("Transcribe returned no text", true);
  } catch (error) {
    if (error instanceof GeminiError && !error.retryable && !error.message.includes("HTTP 400")) throw error;
    const text = await generateText(env, MODELS.transcribeFallback, [
      { fileData: { mimeType: file.mimeType, fileUri: file.uri } },
      { text: "Transcribe this phone call verbatim from start to finish. Speakers may switch between English and Hindi/Hinglish mid-call — transcribe EVERY word in both languages without skipping. Keep Hindi in Devanagari and English in English, as spoken. Start each speaker turn on a new line as 'A: ...' or 'B: ...'. Return only the transcript." },
    ], timeout);
    const lines = text.split(/\n+/).map((line) => {
      const match = line.match(/^\s*([AB])\s*:\s*(.*)$/);
      return match ? { sec: 0, speaker: match[1] === "A" ? "S1" : "S2", text: match[2] } : { sec: 0, speaker: "", text: line.trim() };
    }).filter((l) => l.text);
    return { lines, model: MODELS.transcribeFallback[0]! };
  }
}

// ---------- Text generation ----------

type Part = { text: string } | { fileData: { mimeType: string; fileUri: string } } | { inlineData: { mimeType: string; data: string } };

async function generate(env: Env, model: string, parts: Part[], json: boolean, timeout: number, system?: string): Promise<string> {
  const response = await call(env, `${BASE}/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: [{ role: "user", parts }],
      generationConfig: { ...(json ? { responseMimeType: "application/json" } : {}), thinkingConfig: { thinkingLevel: "low" }, maxOutputTokens: 16_384 },
    }),
  }, timeout);
  const data = (await response.json()) as { candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
  const candidate = data.candidates?.[0];
  if (candidate?.finishReason && candidate.finishReason !== "STOP") throw new GeminiError(`Gemini stopped: ${candidate.finishReason}`, candidate.finishReason === "MAX_TOKENS");
  const text = (candidate?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join("").trim();
  if (!text) throw new GeminiError("Gemini returned nothing.", true);
  return text;
}

export async function generateText(env: Env, models: string[], parts: Part[], timeout = 120_000, system?: string): Promise<string> {
  let last: unknown;
  for (const model of orderedModels(models)) {
    try {
      return await generate(env, model, parts, false, timeout, system);
    } catch (error) {
      last = error;
      noteModelError(model, error);
      if (error instanceof GeminiError && !error.retryable) break;
    }
  }
  throw last;
}

/** JSON output with model fallback. The caller validates the shape. */
export async function generateJson<T>(env: Env, models: string[], system: string, prompt: string, timeout = 120_000): Promise<T> {
  let last: unknown;
  for (const model of orderedModels(models)) {
    try {
      const text = await generate(env, model, [{ text: prompt }], true, timeout, system);
      let parsed: unknown = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
      // Some models wrap the object in an array or under a single key ({"analysis": {...}}).
      if (Array.isArray(parsed) && parsed.length === 1) parsed = parsed[0];
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const values = Object.values(parsed);
        if (values.length === 1 && values[0] && typeof values[0] === "object" && !Array.isArray(values[0])) parsed = values[0];
      }
      if (!parsed || typeof parsed !== "object") throw new GeminiError(`${model} returned JSON of the wrong shape.`, true);
      return parsed as T;
    } catch (error) {
      last = error;
      noteModelError(model, error);
      if (error instanceof GeminiError && !error.retryable) break;
    }
  }
  throw last instanceof Error ? last : new GeminiError("Gemini failed.", true);
}

/** Reads a PDF/brochure into plain Markdown text for the knowledge base. */
export async function extractDocument(env: Env, data: ArrayBuffer, mime: string): Promise<string> {
  const bytes = new Uint8Array(data);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return generateText(env, ["gemini-3.1-flash-lite", "gemini-3.6-flash"], [
    { inlineData: { mimeType: mime, data: btoa(binary) } },
    { text: "Extract every fact from this real-estate document as clean Markdown: project details, sizes, prices, payment plans, amenities, approvals, dates. Keep tables as Markdown tables. Do not add anything that is not in the document." },
  ], 180_000);
}
