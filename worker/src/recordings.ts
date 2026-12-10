import type { Env } from "./env";

/**
 * Call recordings live in Workers KV, which the Cloudflare free plan includes without a card.
 * KV allows 25 MiB per value and 1 GB in total on the free plan, so each recording expires after
 * RECORDING_DAYS. Transcripts, scores and summaries stay in D1 for good.
 */
export const MAX_RECORDING_BYTES = 25 * 1024 * 1024;
export const RECORDING_DAYS = 14;

interface RecordingMeta { type: string; size: number }

export async function putRecording(env: Env, key: string, body: ReadableStream, type: string, size: number): Promise<void> {
  await env.RECORDINGS.put(key, body, { expirationTtl: RECORDING_DAYS * 86_400, metadata: { type, size } satisfies RecordingMeta });
}

export async function putRecordingBytes(env: Env, key: string, bytes: ArrayBuffer, type: string): Promise<void> {
  await env.RECORDINGS.put(key, bytes, { expirationTtl: RECORDING_DAYS * 86_400, metadata: { type, size: bytes.byteLength } satisfies RecordingMeta });
}

/** The recording as a stream, or null when it is missing or has expired. */
export async function getRecording(env: Env, key: string): Promise<{ body: ReadableStream; type: string; size: number } | null> {
  const { value, metadata } = await env.RECORDINGS.getWithMetadata<RecordingMeta>(key, "stream");
  if (!value || !metadata) return null;
  return { body: value, type: metadata.type, size: metadata.size };
}

/** The whole recording in memory (at most 25 MiB), for Range requests from the audio player. */
export async function getRecordingBytes(env: Env, key: string): Promise<{ bytes: ArrayBuffer; type: string } | null> {
  const { value, metadata } = await env.RECORDINGS.getWithMetadata<RecordingMeta>(key, "arrayBuffer");
  if (!value) return null;
  return { bytes: value, type: metadata?.type || "audio/ogg" };
}

/** Serves an audio ArrayBuffer with HTTP Range support so browsers can seek. */
export function streamAudioBytes(bytes: ArrayBuffer, type: string, request: Request): Response {
  const range = request.headers.get("range");
  const match = range?.match(/bytes=(\d*)-(\d*)/);
  const size = bytes.byteLength;
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    }
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: {
        "content-type": type,
        "content-range": `bytes ${start}-${end}/${size}`,
        "content-length": String(end - start + 1),
        "accept-ranges": "bytes",
        "cache-control": "private, max-age=3600",
      },
    });
  }
  return new Response(bytes, {
    headers: { "content-type": type, "content-length": String(size), "accept-ranges": "bytes", "cache-control": "private, max-age=3600" },
  });
}
