import type { Env, User } from "./env";
import { HttpError, newId, randomToken, sha256 } from "./http";
import { AGENCY_STAGE_LABELS } from "../../shared/domain";
import { isAgency } from "./ai/pipeline";
import { seedStatements } from "./seed";

const SESSION_COOKIE = "qce_session";
const SESSION_DAYS = 30;
const PAIR_MINUTES = 10;

// ---------- Google sign-in (ID token from Google Identity Services) ----------

interface GoogleClaims { iss: string; aud: string; exp: number; email?: string; email_verified?: boolean; name?: string }
let jwksCache: { keys: (JsonWebKey & { kid: string })[]; until: number } | null = null;

async function googleKeys(): Promise<(JsonWebKey & { kid: string })[]> {
  if (jwksCache && jwksCache.until > Date.now()) return jwksCache.keys;
  const response = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!response.ok) throw new HttpError(502, "Could not reach Google to check the sign-in.");
  const { keys } = (await response.json()) as { keys: (JsonWebKey & { kid: string })[] };
  jwksCache = { keys, until: Date.now() + 3_600_000 };
  return keys;
}

const b64urlBytes = (part: string) => Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function verifyGoogleToken(token: string, clientId: string): Promise<GoogleClaims> {
  const [headerPart, payloadPart, signaturePart] = token.split(".");
  if (!signaturePart) throw new HttpError(401, "Invalid Google sign-in.");
  const header = JSON.parse(new TextDecoder().decode(b64urlBytes(headerPart))) as { kid: string; alg: string };
  if (header.alg !== "RS256") throw new HttpError(401, "Invalid Google sign-in.");
  const jwk = (await googleKeys()).find((k) => k.kid === header.kid);
  if (!jwk) throw new HttpError(401, "Google sign-in key not recognised; try again.");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(signaturePart), new TextEncoder().encode(`${headerPart}.${payloadPart}`));
  if (!valid) throw new HttpError(401, "Invalid Google sign-in.");
  const claims = JSON.parse(new TextDecoder().decode(b64urlBytes(payloadPart))) as GoogleClaims;
  if (!["accounts.google.com", "https://accounts.google.com"].includes(claims.iss) || claims.aud !== clientId) {
    throw new HttpError(401, "This sign-in was not made for QCaller Enterprise.");
  }
  if (claims.exp * 1000 < Date.now()) throw new HttpError(401, "Google sign-in expired; try again.");
  if (!claims.email || claims.email_verified === false) throw new HttpError(401, "Your Google account email is not verified.");
  return claims;
}

/**
 * Finds the active user for an email. The very first sign-in with OWNER_EMAIL creates the company and its owner,
 * so a fresh deployment needs no manual database setup.
 */
export async function userForEmail(env: Env, email: string, name: string | undefined): Promise<User> {
  const normalized = email.trim().toLowerCase();
  const existing = await env.DB.prepare("SELECT * FROM users WHERE lower(email) = ?").bind(normalized).first<User>();
  if (existing) {
    if (!existing.active) throw new HttpError(403, "Your access has been turned off. Ask the owner.");
    return existing;
  }
  // OWNER_EMAIL may list several owners, comma-separated. The first to sign in creates the company; the others join it.
  const owners = (env.OWNER_EMAIL || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (owners.includes(normalized)) {
    const userId = newId("u");
    const now = Date.now();
    const company = await env.DB.prepare("SELECT id FROM companies ORDER BY created_at LIMIT 1").first<{ id: string }>();
    if (company) {
      await env.DB.prepare("INSERT INTO users (id, company_id, email, name, role, created_at) VALUES (?, ?, ?, ?, 'owner', ?)")
        .bind(userId, company.id, normalized, name || normalized.split("@")[0], now).run();
      return (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<User>())!;
    }
    const companyId = newId("co");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO companies (id, name, created_at) VALUES (?, ?, ?)").bind(companyId, env.COMPANY_NAME || "My company", now),
      env.DB.prepare("INSERT INTO users (id, company_id, email, name, role, created_at) VALUES (?, ?, ?, ?, 'owner', ?)")
        .bind(userId, companyId, normalized, name || normalized.split("@")[0], now),
      env.DB.prepare("INSERT INTO settings (company_id, report_email, stage_labels) VALUES (?, ?, ?)")
        .bind(companyId, normalized, JSON.stringify(isAgency(env) ? AGENCY_STAGE_LABELS : {})),
      // The starting projects are One Group's; an agency starts empty.
      ...(isAgency(env) ? [] : seedStatements(env, companyId, userId, now)),
    ]);
    return (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<User>())!;
  }
  throw new HttpError(403, `${email} isn't on the team yet. Ask the owner to add you.`);
}

export async function startSession(env: Env, user: User): Promise<string> {
  const token = randomToken();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), user.id, Date.now() + SESSION_DAYS * 86_400_000).run();
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}`;
}

export async function endSession(env: Env, request: Request): Promise<string> {
  const token = cookie(request, SESSION_COOKIE);
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function cookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

export async function sessionUser(env: Env, request: Request): Promise<User> {
  const token = cookie(request, SESSION_COOKIE);
  if (!token) throw new HttpError(401, "Please sign in.");
  const user = await env.DB.prepare(
    "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1",
  ).bind(await sha256(token), Date.now()).first<User>();
  if (!user) throw new HttpError(401, "Your session ended. Please sign in again.");
  return user;
}

// ---------- Phone pairing ----------

export async function createPairCode(env: Env, userId: string): Promise<{ code: string; expires_at: number }> {
  const digits = crypto.getRandomValues(new Uint32Array(1))[0] % 100_000_000;
  const code = String(digits).padStart(8, "0");
  const expires_at = Date.now() + PAIR_MINUTES * 60_000;
  await env.DB.prepare("DELETE FROM pair_codes WHERE user_id = ? OR expires_at < ?").bind(userId, Date.now()).run();
  await env.DB.prepare("INSERT INTO pair_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)").bind(await sha256(code), userId, expires_at).run();
  return { code, expires_at };
}

export async function claimPairCode(env: Env, code: string, label: string | null, appVersion: string | null) {
  const clean = code.replace(/\D/g, "");
  const row = await env.DB.prepare(
    "SELECT p.user_id FROM pair_codes p JOIN users u ON u.id = p.user_id WHERE p.code_hash = ? AND p.expires_at > ? AND u.active = 1",
  ).bind(await sha256(clean), Date.now()).first<{ user_id: string }>();
  if (!row) throw new HttpError(400, "That code is wrong or has expired. Make a new one in the CRM.");
  const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(row.user_id).first<User>())!;
  const token = randomToken();
  const deviceId = newId("dev");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM pair_codes WHERE user_id = ?").bind(user.id),
    env.DB.prepare("INSERT INTO devices (id, token_hash, user_id, company_id, label, app_version, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(deviceId, await sha256(token), user.id, user.company_id, label, appVersion, Date.now(), Date.now()),
  ]);
  return { token, device_id: deviceId, user };
}

export async function deviceUser(env: Env, request: Request): Promise<{ user: User; deviceId: string }> {
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) throw new HttpError(401, "This phone isn't paired.");
  const row = await env.DB.prepare(
    "SELECT d.id AS device_id, u.* FROM devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash = ? AND u.active = 1",
  ).bind(await sha256(token)).first<User & { device_id: string }>();
  if (!row) throw new HttpError(401, "This phone was unpaired. Pair it again from the CRM.");
  const version = request.headers.get("x-app-version");
  await env.DB.prepare("UPDATE devices SET last_seen_at = ?, app_version = COALESCE(?, app_version) WHERE id = ?").bind(Date.now(), version, row.device_id).run();
  const { device_id, ...user } = row;
  return { user, deviceId: device_id };
}

// ---------- Who can see what ----------

export const isLeader = (user: User) => user.role === "owner" || user.role === "manager";

export function requireRole(user: User, ...roles: User["role"][]) {
  if (!roles.includes(user.role)) throw new HttpError(403, "You don't have access to this.");
}

/**
 * SQL condition limiting rows to what the user may see, on a table alias with assigned_to / user_id column.
 * owner: whole company. manager (v2): self + direct reports. rep: own rows only.
 */
export function scope(user: User, column: string): { sql: string; args: unknown[] } {
  if (user.role === "owner") return { sql: "1 = 1", args: [] };
  if (user.role === "manager") {
    return { sql: `(${column} = ? OR ${column} IN (SELECT id FROM users WHERE manager_id = ?))`, args: [user.id, user.id] };
  }
  return { sql: `${column} = ?`, args: [user.id] };
}
