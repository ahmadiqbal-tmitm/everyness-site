import { EmailMessage } from "cloudflare:email";

// Everyness website: serves the static site, and turns "Book a call" form
// submissions into an email to Ahmad. The destination address is kept out of
// this public repository: it is read from the LEAD_TO secret set in Cloudflare.

const clean = (v, max) => String(v ?? "").replace(/\r/g, "").trim().slice(0, max);
const oneLine = (v) => v.replace(/[\n\t]+/g, " ");
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const encodeHeader = (s) => (/^[\x20-\x7E]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const json = (body, status = 200) => Response.json(body, { status });

async function handleLead(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: "bad_request" }, 400);
  }

  // Bots fill every field, people never see this one.
  if (clean(form.get("company_fax"), 200)) return json({ ok: true });

  const name = oneLine(clean(form.get("name"), 120));
  const email = oneLine(clean(form.get("email"), 200));
  const website = oneLine(clean(form.get("website"), 300));

  if (!name || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) {
    return json({ ok: false, error: "invalid" }, 400);
  }
  if (!env.LEAD_TO) return json({ ok: false, error: "not_configured" }, 500);

  const when = new Date().toLocaleString("en-GB", { timeZone: "Asia/Dubai", dateStyle: "medium", timeStyle: "short" });
  const body = [
    "A new lead came in from everyness.ai.",
    "",
    `Name: ${name}`,
    `Email: ${email}`,
    `Website: ${website || "(none given)"}`,
    "",
    `Received: ${when} (Dubai time)`,
    "",
    "Hit reply to answer them directly.",
  ].join("\r\n");

  const from = "leads@everyness.ai";
  const raw = [
    `From: ${encodeHeader("Everyness website")} <${from}>`,
    `To: <${env.LEAD_TO}>`,
    `Reply-To: ${encodeHeader(name)} <${email}>`,
    `Subject: ${encodeHeader(`New lead: ${name}`)}`,
    `Message-ID: <${crypto.randomUUID()}@everyness.ai>`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(body).replace(/.{76}/g, "$&\r\n"),
  ].join("\r\n");

  try {
    await env.LEADS.send(new EmailMessage(from, env.LEAD_TO, raw));
  } catch (e) {
    console.error("lead email failed", e && e.message);
    return json({ ok: false, error: "send_failed" }, 502);
  }
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/lead") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleLead(request, env);
    }
    // new.everyness.ai shows the experimental version kept in public/new.
    // Anything it doesn't have (like /book) falls back to the main site's files.
    if (url.hostname === "new.everyness.ai" && !url.pathname.startsWith("/new/")) {
      const alt = new URL(url);
      alt.pathname = "/new" + url.pathname;
      const res = await env.ASSETS.fetch(new Request(alt, request));
      if (res.status !== 404) return res;
    }
    return env.ASSETS.fetch(request);
  },
};
