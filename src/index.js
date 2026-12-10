import { EmailMessage } from "cloudflare:email";

// Everyness website: serves the static site and turns what visitors send into
// an email to Ahmad. The destination address is kept out of this public
// repository: it is read from the LEAD_TO secret set in Cloudflare.
//
//   /api/problem  the homepage box: "What's your hardest problem?" plus an email
//   /api/tidy     distills a voice note into one problem statement (Claude Haiku, needs the
//                 ANTHROPIC_API_KEY secret; without it, only filler words go)
//   /api/lead     the old "Book a call" form, kept for any links still out there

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

async function sendMail(env, { replyName, replyTo, subject, body }) {
  const from = "leads@everyness.ai";
  const raw = [
    `From: ${encodeHeader("Everyness website")} <${from}>`,
    `To: <${env.LEAD_TO}>`,
    `Reply-To: ${replyName ? encodeHeader(replyName) + " " : ""}<${replyTo}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Message-ID: <${crypto.randomUUID()}@everyness.ai>`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(body).replace(/.{76}/g, "$&\r\n"),
  ].join("\r\n");
  await env.LEADS.send(new EmailMessage(from, env.LEAD_TO, raw));
}

async function handleProblem(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: "bad_request" }, 400);
  }
  if (clean(form.get("company_fax"), 200)) return json({ ok: true });

  const problem = clean(form.get("problem"), 2000);
  const said = clean(form.get("transcript"), 6000);
  const email = oneLine(clean(form.get("email"), 200));
  if (problem.length < 3 || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) {
    return json({ ok: false, error: "invalid" }, 400);
  }
  if (!env.LEAD_TO) return json({ ok: false, error: "not_configured" }, 500);

  const when = new Date().toLocaleString("en-GB", { timeZone: "Asia/Dubai", dateStyle: "medium", timeStyle: "short" });
  const body = [
    problem,
    "",
    ...(said ? ["", "What they said, word for word (voice note):", said, ""] : []),
    "",
    `From: ${email}`,
    `Received: ${when} (Dubai time)`,
    "Hit reply to answer them directly.",
  ].join("\r\n");
  try {
    await sendMail(env, { replyTo: email, subject: "Problem entered", body });
  } catch (e) {
    console.error("problem email failed", e && e.message);
    return json({ ok: false, error: "send_failed" }, 502);
  }
  return json({ ok: true });
}

// Without Claude, at least take out the obvious filler words.
const stripFillers = (t) =>
  t.replace(/\b(um+|uh+|erm+|you know|i mean|basically|kind of|sort of)\b,?\s*/gi, "").replace(/\s+/g, " ").trim();

async function handleTidy(request, env) {
  const origin = request.headers.get("origin") || "";
  if (origin && !/^https:\/\/(www\.)?everyness\.ai$/.test(origin)) return json({ ok: false, error: "origin" }, 403);
  let input;
  try {
    input = await request.json();
  } catch {
    return json({ ok: false, error: "bad_request" }, 400);
  }
  const distill = input && input.mode === "distill";
  const text = clean(input && input.text, distill ? 6000 : 600);
  const before = clean(input && input.before, 2000);
  if (!text) return json({ text: "" });
  if (!env.ANTHROPIC_API_KEY) return json({ text: stripFillers(text) });

  // distill: everything they said, boiled down to one problem statement when they stop speaking
  const prompt = distill ? [
    "Below is a transcript of someone speaking out loud about the hardest problem in their business.",
    "Distill it into a clear, concise problem statement in the first person, at most three sentences.",
    'Start with their goal and why it matters to them. Then state the need in the form "I need … so that …" or "I want to be able to … so that …".',
    "Keep the specifics that matter: time frames, numbers, tools, who it is for, and any lesson they drew from a story.",
    "Drop only filler, repetition and side stories that do not change the problem. Do not invent anything they did not say.",
    "Write it in the same language they spoke; in Arabic, use the natural equivalent of that form.",
    "Return only the statement, with no quotes or commentary.",
    `Transcript: ${text}`,
  ].join("\n") : [
    "Someone is speaking out loud, describing the hardest problem in their business. Below is one sentence they just finished, transcribed from speech.",
    "Rewrite it so it is clear and concise: remove filler words (um, uh, like, you know, so, basically, I mean), false starts and repetition, and fix the grammar.",
    "Keep their meaning, facts, numbers and first-person voice. Do not add anything they did not say. Keep the same language they spoke.",
    "If the sentence is already clear, grammatically correct and free of filler words, return it exactly as it is, word for word.",
    "If it contains nothing of substance, return nothing at all.",
    "Return only the rewritten sentence, with no quotes or commentary.",
    before ? `What they have said so far, already tidied, for context only: ${before}` : "",
    `Sentence: ${text}`,
  ].filter(Boolean).join("\n");

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 500, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(distill ? 12000 : 6000),
    });
    if (!r.ok) throw new Error(`anthropic ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    const out = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("").trim().replace(/^["“]|["”]$/g, "");
    return json({ text: out });
  } catch (e) {
    console.error("tidy failed", e && e.message);
    return json({ text: stripFillers(text) });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/problem" || url.pathname === "/api/tidy") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return url.pathname === "/api/problem" ? handleProblem(request, env) : handleTidy(request, env);
    }
    // The problem box on the homepage replaces the old booking page.
    if (url.pathname === "/book" || url.pathname === "/book.html") {
      return Response.redirect(new URL("/", url).toString(), 301);
    }
    if (url.pathname === "/api/lead") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleLead(request, env);
    }
    // new.everyness.ai was an experiment and has been retired.
    if (url.hostname === "new.everyness.ai" || url.pathname.startsWith("/new/")) {
      return new Response("Not found", { status: 404 });
    }
    return env.ASSETS.fetch(request);
  },
};
