// Wakes a paired phone through Firebase Cloud Messaging, so it fetches its new notifications right away instead of on its
// next 15-minute check. The message is empty: names, numbers and texts only travel between the phone and this CRM.
import type { Env } from "./env";
import { parseJson } from "./http";
import { getGoogleAccessToken } from "./sales-sheet/google-sheets";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const PACKAGE = "com.callarchive.phone";

/** What the phone needs to receive messages, from Firebase's google-services.json. Not secret. */
export function pushConfig(env: Env) {
  const file = parseJson<any>(env.FIREBASE_ANDROID_CONFIG, null);
  const client = file?.client?.find((c: any) => c.client_info?.android_client_info?.package_name === PACKAGE);
  const config = {
    project_id: file?.project_info?.project_id, sender_id: file?.project_info?.project_number,
    app_id: client?.client_info?.mobilesdk_app_id, api_key: client?.api_key?.[0]?.current_key,
  };
  return Object.values(config).every((value) => typeof value === "string" && value) ? config as Record<keyof typeof config, string> : null;
}

/** Never throws: without a push, the phone still finds the notification on its next check. */
export async function wakePhones(env: Env, userId: string): Promise<void> {
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) return;
  try {
    const phones = await env.DB.prepare("SELECT id, fcm_token FROM devices WHERE user_id = ? AND fcm_token IS NOT NULL").bind(userId)
      .all<{ id: string; fcm_token: string }>();
    if (!phones.results.length) return;
    const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON) as { project_id: string; client_email: string; private_key: string };
    const access = await getGoogleAccessToken(account, SCOPE);
    await Promise.all(phones.results.map(async (phone) => {
      const response = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
        method: "POST",
        headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
        body: JSON.stringify({ message: { token: phone.fcm_token, data: { kind: "check" }, android: { priority: "HIGH", ttl: "3600s" } } }),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return;
      console.warn("push failed", response.status);
      // The app was removed or its token replaced; the phone sends a new one when it has it.
      if (response.status === 404) await env.DB.prepare("UPDATE devices SET fcm_token = NULL WHERE id = ? AND fcm_token = ?").bind(phone.id, phone.fcm_token).run();
    }));
  } catch (error) {
    console.warn("push failed", (error as Error).message);
  }
}
