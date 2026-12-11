// Official Meta WhatsApp Cloud API client for sending the daily Sales Report to individual numbers.
import type { Env } from "../env";

const GRAPH_BASE = "https://graph.facebook.com/v21.0";

export function parseWhatsAppRecipients(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;\s]+/)
    .map((n) => n.replace(/\D/g, ""))
    .map((digits) => (digits.length === 10 && /^[6-9]/.test(digits) ? `91${digits}` : digits))
    .filter((digits) => digits.length >= 10 && digits.length <= 15);
}

export function isWhatsAppConfigured(env: Env): boolean {
  return !!env.WA_ACCESS_TOKEN && !!env.WA_PHONE_NUMBER_ID && parseWhatsAppRecipients(env.WA_REPORT_RECIPIENTS).length > 0;
}

export interface WhatsAppSendResult {
  recipient: string;
  ok: boolean;
  messageId?: string;
  error?: string;
}

/**
 * Sends the daily report to each configured individual WhatsApp number via Meta Cloud API.
 * Uses an approved template when `WA_TEMPLATE_NAME` is set (required for business-initiated pushes
 * outside the 24h reply window), otherwise sends a direct text message.
 */
export async function sendWhatsAppSalesReport(
  env: Env,
  reportText: string,
  overrideRecipients?: string[],
): Promise<{ sent: number; failed: number; results: WhatsAppSendResult[] }> {
  if (!env.WA_ACCESS_TOKEN || !env.WA_PHONE_NUMBER_ID) {
    throw new Error("Official WhatsApp Cloud API is not configured (set WA_ACCESS_TOKEN and WA_PHONE_NUMBER_ID).");
  }
  const recipients = overrideRecipients?.length
    ? parseWhatsAppRecipients(overrideRecipients.join(","))
    : parseWhatsAppRecipients(env.WA_REPORT_RECIPIENTS);
  if (!recipients.length) {
    throw new Error("No WhatsApp recipients configured (set WA_REPORT_RECIPIENTS).");
  }

  const endpoint = `${GRAPH_BASE}/${encodeURIComponent(env.WA_PHONE_NUMBER_ID)}/messages`;
  const templateName = env.WA_TEMPLATE_NAME?.trim();
  const templateLang = env.WA_TEMPLATE_LANG?.trim() || "en";
  const results: WhatsAppSendResult[] = [];

  for (const to of recipients) {
    const payload = templateName
      ? {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "template",
          template: {
            name: templateName,
            language: { code: templateLang },
            components: [
              {
                type: "body",
                parameters: [{ type: "text", text: reportText.replace(/\n/g, " | ").slice(0, 1024) }],
              },
            ],
          },
        }
      : {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "text",
          text: { preview_url: false, body: reportText },
        };

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.WA_ACCESS_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as {
        messages?: { id?: string }[];
        error?: { message?: string; code?: number };
      };
      if (!res.ok) {
        results.push({
          recipient: to,
          ok: false,
          error: data.error?.message || `WhatsApp HTTP ${res.status}`,
        });
      } else {
        results.push({ recipient: to, ok: true, messageId: data.messages?.[0]?.id });
      }
    } catch (error) {
      results.push({ recipient: to, ok: false, error: (error as Error).message });
    }
  }

  return {
    sent: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
}
