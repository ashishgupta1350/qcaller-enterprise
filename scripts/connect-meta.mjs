// Connects the Page's lead forms and Firebase to the Invert Digital CRM. Safe to run again; prints no keys.
//   node scripts/connect-meta.mjs save     reads the keys below and saves what the CRM needs in .env.invert
//   node scripts/connect-meta.mjs connect  after deploying: tells Meta where to send new leads
// Before "save", put these in .env.meta (git-ignored):
//   META_APP_ID=…  META_APP_SECRET=…  META_TOKEN=…(system user token)
//   FIREBASE_SERVICE_ACCOUNT_FILE=…  FIREBASE_ANDROID_FILE=…(google-services.json)   optional, full paths
import fs from "node:fs";
import { createHash } from "node:crypto";

const GRAPH = "https://graph.facebook.com/v27.0";
const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8").replace(/^\uFEFF/, "");
const keys = Object.fromEntries(read(".env.meta").split(/\r?\n/).map((line) => line.match(/^\s*(\w+)\s*=\s*(.*?)\s*$/)).filter(Boolean)
  .map(([, name, value]) => [name, value.replace(/^"(.*)"$/, "$1")]));
const secrets = JSON.parse(read(".env.invert"));
const config = read("wrangler.invert.jsonc");
const page = config.match(/"META_PAGE_ID":\s*"(\d+)"/)[1];
const callback = "https://invert-digital-crm.ashishgupta1350.workers.dev/api/integrations/meta";

async function graph(path, token, form) {
  const response = await fetch(`${GRAPH}/${path}`, {
    method: form ? "POST" : "GET", headers: { authorization: `Bearer ${token}` }, body: form && new URLSearchParams(form),
  });
  const data = await response.json();
  if (data.error) throw new Error(`Meta: ${data.error.message} (code ${data.error.code})`);
  return data;
}
const need = (name) => { if (!keys[name]) throw new Error(`${name} is missing in .env.meta`); return keys[name]; };

const step = process.argv[2];
if (step === "save") {
  if (keys.META_TOKEN) {
    const about = (await graph(`debug_token?input_token=${encodeURIComponent(need("META_TOKEN"))}`, `${need("META_APP_ID")}|${need("META_APP_SECRET")}`)).data;
    console.log("token valid:", about.is_valid, "| expires:", about.expires_at ? new Date(about.expires_at * 1000).toISOString() : "never");
    console.log("permissions:", (about.scopes ?? []).join(", "));
    const found = await graph(`${page}?fields=name,access_token`, need("META_TOKEN"));
    if (!found.access_token) throw new Error("The token has no access to the Page. Assign the Page to the system user.");
    const forms = await graph(`${page}/leadgen_forms?fields=name,leads.limit(1){id}`, found.access_token);
    console.log(`page: ${found.name} | forms: ${forms.data.length} | forms with readable leads: ${forms.data.filter((f) => f.leads?.data?.length).length}`);
    secrets.META_PAGE_TOKEN = found.access_token;
    secrets.META_APP_SECRET = keys.META_APP_SECRET;
  }
  for (const [file, name] of [["FIREBASE_SERVICE_ACCOUNT_FILE", "FIREBASE_SERVICE_ACCOUNT_JSON"], ["FIREBASE_ANDROID_FILE", "FIREBASE_ANDROID_CONFIG"]]) {
    if (keys[file]) secrets[name] = JSON.stringify(JSON.parse(fs.readFileSync(keys[file], "utf8")));
  }
  fs.writeFileSync(new URL("../.env.invert", import.meta.url), JSON.stringify(secrets, null, 2));
  console.log("saved in .env.invert:", Object.keys(secrets).join(", "));
} else if (step === "connect") {
  const verify = createHash("sha256").update(`qcaller-meta-verify:${need("META_APP_SECRET")}`).digest("hex");
  await graph(`${need("META_APP_ID")}/subscriptions`, `${keys.META_APP_ID}|${keys.META_APP_SECRET}`,
    { object: "page", callback_url: callback, fields: "leadgen", verify_token: verify, include_values: "true" });
  await graph(`${page}/subscribed_apps`, secrets.META_PAGE_TOKEN, { subscribed_fields: "leadgen" });
  const apps = await graph(`${page}/subscribed_apps`, secrets.META_PAGE_TOKEN);
  console.log("connected:", apps.data.map((app) => `${app.name} → ${(app.subscribed_fields ?? []).join(", ")}`).join("; "));
} else {
  console.log("Use: node scripts/connect-meta.mjs save | connect");
}
