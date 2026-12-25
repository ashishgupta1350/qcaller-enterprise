# QCaller phone API (v1)

How a paired QCaller phone talks to QCaller Enterprise. Source: `worker/src/api/device.ts`.

- Base URL: the CRM address the owner gives the rep (for example `https://crm.example.com`). Local testing: `http://127.0.0.1:8787` (the phone reaches it via `adb reverse tcp:8787 tcp:8787`).
- All bodies are JSON (`content-type: application/json`) except the recording upload.
- Every call except `claim` sends `Authorization: Bearer <token>` and `X-App-Version: <versionName>`.
- Errors: non-2xx status with `{ "error": "Plain-English message" }`. `401` means the phone was unpaired or the person was removed: forget the token and show "Pair again".
- Times are Unix milliseconds. Phone numbers are E.164 (`+919812345210`).
- Everyone who can see a lead gets its full number in `phone` (reps too, since 25 Dec 2026). `phone_masked` is still sent for older app versions. To place a call, `GET /leads/{id}/dial` still works.

## Pairing

`POST /api/device/claim` (no token)
```json
{ "code": "12345678", "label": "OnePlus 12", "app_version": "0.5.0" }
```
→ `200 { "token": "…", "device_id": "dev_…", "user": { "id": "u_…", "name": "Asha", "role": "rep" } }`

The owner makes the 8-digit code in the CRM (Team › Pair phone). It's valid for 10 minutes and works once. The QR code holds `qcaller-enterprise://pair?server=<base url>&code=<code>`. Keep the token encrypted (Android Keystore), never in logs.

`POST /api/device/unpair` → `{ ok: true }` (token stops working).

## Session data

`GET /api/device/me`
```json
{
  "user": { "id": "u_…", "name": "Asha", "role": "rep" },
  "company": { "id": "co_…", "name": "One Group" },
  "settings": {
    "upload_policy": "choose",          // "all" | "leads" | "choose"
    "reps_see_scores": true,
    "stages": [{ "id": "new", "label": "New", "default_label": "New" }, …],
    "criteria": [{ "id": "facts", "label": "Project facts", "hint": "…" }, …]
  },
  "projects": [{ "id": "pr_…", "name": "The Clermont", "city": "Mohali", "status": "active" }],
  "push": { "project_id": "…", "sender_id": "…", "app_id": "…", "api_key": "…" },  // Firebase, or null when not set up
  "server_time": 1765100000000
}
```
Call it on app start, and after pairing, to refresh the policy, stage names and projects.

Stage ids are fixed: `new, contacted, interested, visit_booked, visit_done, negotiation, booked, lost`. Show the `label`s, because the owner can rename them.

## Today's calls

`GET /api/device/today` → `{ "items": [Lead + reason + priority], "server_time": … }`, already sorted (highest priority first).

`GET /api/device/activity?day=YYYY-MM-DD` → `{ day, stats, calls, review }`. Always limited to the paired user's calls for the selected IST day. `calls` contains the 200 most recent records for that day without phone numbers. `review` is the saved end-of-day AI summary when available and allowed by company settings.

`GET /api/device/followups` → `{ items: [{ id, name, next_call_at }] }` for the paired rep's open leads with follow-ups in the next 30 days. The phone uses this to schedule local reminders.

`reason`: `"new"` (never called), `"followup"` (`next_call_at` is today or overdue), `"retry"` (unanswered, retry gap passed).

Lead object (same shape in `today`, `leads`, `leads/{id}`):
```json
{
  "id": "ld_…", "project_id": "pr_…", "project_name": "The Clermont", "name": "Sangeeta",
  "phone": "+919812345210", "phone_masked": "98XXXXX210", "email": null, "source": "manual", "form_name": null,
  "stage": "new", "lost_reason": null, "assigned_to": "u_…", "rep_name": "Asha",
  "budget": "1.5 Cr", "configuration": "3 BHK", "purpose": "own use", "notes": null,
  "next_call_at": null, "next_call_reason": null, "attempts": 0, "last_call_at": null, "last_whatsapp_at": null,
  "buyer_potential": 6, "created_at": …, "updated_at": …,
  "reason": "new", "priority": 400
}
```
Owners and managers get the real `phone`; reps get `null`.

## Leads

- `GET /api/device/leads?q=&stage=` → `{ items: [Lead] }`, the rep's own leads.
- `GET /api/device/leads?page=1` → `{ items: [Lead], next_cursor: string | null }`, up to 200 leads per page across all stages. Continue with `page=1&after=<next_cursor>`, keeping any filters the same, until the cursor is null.
- `POST /api/device/leads` `{ name, phone, project_id?, budget?, configuration?, purpose?, notes? }` → `201` lead detail. This adds a walk-in lead, always assigned to the caller. Returns `409` if the number is already in the CRM.

`PUT /api/device/calls/:id/details` records the calling rep's after-call choices on the linked lead. Send any of `stage`, `lost_reason`, `budget`, `configuration`, and `next_call_at` (Unix time in milliseconds). Omit fields the rep left blank. A supplied `next_call_at: null` explicitly clears the follow-up. Save these choices before uploading the recording when possible. The settings are authoritative even if audio was already uploaded. The response is the updated lead.
- `GET /api/device/leads/{id}` → `{ lead, chat: Chat | null, events: [{ id, kind, data, created_at, user_name }], calls: [Call] }`
- `PUT /api/device/leads/{id}` `{ budget?, configuration?, purpose? }` → updated lead. Omitted fields keep their current values. Send an empty string to clear a field.
- `POST /api/device/leads/{id}/archive` `{ archived: true | false }` → updated lead. Owners and managers only. Archived leads (`archived_at` set) are left out of every list except `GET /api/device/leads?page=1&archived=1`, and return by themselves when the person enquires again.
- `GET /api/device/dashboard` → today's numbers and charts, the same as the CRM's home screen (`Dashboard` in `web/src/api.ts`).
- `GET /api/device/leads/{id}/dial` → `{ phone: "+91…" }`. It's logged as a dial event. Use it only to start the call. With `?for=whatsapp` it's logged as WhatsApp being opened.
- `POST /api/device/leads/{id}/stage` `{ stage, lost_reason? }` → updated lead. `lost` needs a `lost_reason`.
- `POST /api/device/leads/{id}/note` `{ text, call_id? }` → `{ ok: true }`. With `call_id`, sending the same note again adds it only once.
- `PUT /api/device/leads/{id}/chat` `{ text }` → `{ added, chat }`. `text` is a WhatsApp chat pasted as copied messages, an exported chat or plain text (at most 400,000 characters). It is merged into the lead's one saved chat; messages already there are kept once. The AI analyses it within a minute or two. Chat: `{ status: "queued" | "ready" | "failed", message_count, last_message_at, updated_at, summary, analysis, error }`, with `analysis` as in a Call.
- `POST /api/device/leads/{id}/followup` `{ at: <ms or null>, reason?: "Call after 5 pm" }` → updated lead.
- `GET /api/device/lead-keys` → `{ items: [{ key, lead_id, name, phone, phone_masked }], server_time }`. `key` is the SHA-256 hex of the lead's E.164 number; `phone` is the number itself, for display. Reps get their assigned leads; owners and managers get all of the company's. QCaller fetches it on every sync (app open and every 15 minutes) and treats any call whose number has a listed key as a CRM-lead call: incoming or outgoing, and however it was dialled.
- `POST /api/device/lookup` `{ phone }` → `{ known: true, lead: { id, name, project_name, phone, phone_masked } | null }` or `{ known: false, lead: null }`. Use it to decide the upload policy for calls that weren't started from Today, and to show the lead's name on incoming calls. `lead` is `null` when the number belongs to another rep's lead.

## After a call

**1. Call details**, sent for every call that should go to the CRM (see the policy below):

`POST /api/device/calls`
```json
{
  "id": "c-<callLogId>-<startMillis>",   // stable per call, so retries are safe (idempotent)
  "phone": "+919812345210",
  "direction": "out",                    // "out" | "in"
  "started_at": 1765100000000,
  "duration_sec": 184,
  "answered": true,
  "has_recording": true,
  "lead_id": "ld_…",                     // when the call was started from Today / a lead; else omit
  "contact_name": "Sangeeta",            // optional, used if the number is new to the CRM
  "note": "Wants 3 BHK, call after 6"    // optional, from the after-call sheet
}
```
→ `{ "call_id": "c-…", "lead_id": "ld_…", "status": "metadata" | "no_recording" | …, "upload": true }`

The server updates the lead: attempts count, last call, and `new → contacted` when answered. An unanswered call books the next try by itself (`next_call_reason` "No answer, try again"): 1 hour later for the first three tries, then 10 AM IST the next morning, none after 6 tries. It doesn't replace a later follow-up that is already set, and closed leads get none. A number not yet in the CRM becomes a new lead assigned to this rep. If `upload` is `true`, send the recording.

If an owner deleted this call in the CRM, a retry returns `status: "deleted"` and `upload: false`. Keep any on-device recording under the phone's normal retention rules.

**2. Recording**

`PUT /api/device/calls/{call_id}/recording`, raw audio body, with headers `Content-Type: audio/ogg` (or `audio/mp4`, `audio/mpeg`, `audio/wav`, `audio/webm`, `audio/flac`, `audio/aac`, `audio/opus`) and an exact `Content-Length`. Maximum 25 MB. The server keeps the audio 14 days; transcripts and scores are kept for good.
→ `{ ok: true, status: "uploaded" }`. The server transcribes and analyses it, which takes a minute or two.

Retry on network errors or `5xx` with back-off. Re-sending the same call id is safe. Once status is past `metadata`, the server answers `ok` without storing it again.
An upload retried after deletion returns `{ ok: true, status: "deleted" }` without storing audio.

**3. Result** (optional, for the lead screen)

`GET /api/device/calls/{call_id}` → Call:
```json
{
  "id": "c-…", "lead_id": "ld_…", "lead_name": "Sangeeta", "direction": "out", "started_at": …, "duration_sec": 184,
  "answered": 1, "status": "ready",        // metadata | uploaded | transcribing | analysing | ready | failed | no_recording
  "summary": "…", "score": 72,              // score null in learning mode or when hidden
  "analysis": { "summary", "needs", "buyer_potential", "suggested_stage", "next_call_at", "next_step",
                "scores": { "facts": 8, … }, "tips": ["…"], "wrong_facts": [{ "said", "correct" }] },
  "transcript": [{ "sec": 0, "speaker": "Rep" | "Customer" | "", "text": "…" }],
  "phone": "+919812345210", "phone_masked": "98XXXXX210", "has_recording": true
}
```
`GET /api/device/calls/{call_id}/audio` streams the recording (Range supported).

## Upload policy (`settings.upload_policy`)

| Policy | Call with a CRM lead (started from Today, in `lead-keys`, or `lookup` says known) | Any other call |
|---|---|---|
| `all` | upload | upload |
| `leads` | upload | keep on phone only |
| `choose` (default) | upload | keep on phone only (QCaller 25 Dec 2026 on; older versions asked **Send to CRM** / **Keep private**) |

QCaller asks for details (stage, budget, services, follow-up, note) only after answered calls with CRM leads, in one review list rather than a card per call. Missed and unanswered calls are sent without asking. Uploaded calls skip QCaller's on-phone transcription, because the server transcribes them.

Leads from Meta carry `form_name`, the lead form they came from (e.g. "Invert | App Development"); apps show the part after the last `|` as a tag.

## Notifications

`GET /api/device/notifications?since=<ms>` → `{ items: [{ id, kind, title, body, lead_id, call_id, created_at }], server_time }`

Poll about every 15 minutes (WorkManager periodic), on app open, and when a push arrives. `PUT /api/device/push` `{ token }` registers the phone's Firebase token; the push itself is empty and only means "poll now". Save `server_time` as the next `since`. Show each item as an Android notification; tapping it opens the lead.

Kinds: `lead_assigned`, `call_scored`, `daily_report` (owners), `meta_error` (owner).
