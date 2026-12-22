import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

export function normalizeKenyanPhone(value: unknown): string | null {
  let phone = String(value || "").replace(/[^0-9+]/g, "").replace(/^\+/, "");
  if (phone.startsWith("00")) phone = phone.slice(2);
  if (phone.startsWith("0")) phone = `254${phone.slice(1)}`;
  else if (/^(7|1)\d{8}$/.test(phone)) phone = `254${phone}`;
  if (!/^254(7|1)\d{8}$/.test(phone)) return null;
  return phone;
}

export async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function providerReference(payload: any): string | null {
  return String(
    payload?.message_id ?? payload?.reference ?? payload?.id ??
    payload?.data?.message_id ?? payload?.data?.reference ?? payload?.data?.id ??
    payload?.data?.[0]?.message_id ?? payload?.data?.[0]?.reference ?? payload?.data?.[0]?.id ?? "",
  ).trim() || null;
}

export async function sendTalkSasa(recipients: string[], message: string) {
  const apiUrl = Deno.env.get("TALKSASA_API_URL") || "https://bulksms.talksasa.com/api/v3/sms/send";
  const senderId = Deno.env.get("TALKSASA_SENDER_ID") || "RUDDER";
  const apiKey = Deno.env.get("TALKSASA_API_KEY") || "";
  if (!apiKey) throw new Error("TALKSASA_API_KEY is not configured.");
  const response = await fetch(apiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      recipient: recipients.join(","),
      sender_id: senderId,
      type: "plain",
      message,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const raw = await response.text();
  let payload: any = {};
  try { payload = JSON.parse(raw); } catch { payload = { status: "error", message: raw || `HTTP ${response.status}` }; }
  const accepted = response.ok && String(payload?.status ?? payload?.data?.status ?? "").toLowerCase() === "success";
  return { accepted, httpStatus: response.status, reference: providerReference(payload), payload };
}

export type SmsItem = {
  recipient: string;
  recipientName?: string | null;
  studentId?: string | null;
  message: string;
};

export async function sendSchoolMessages(admin: any, input: {
  schoolId: string;
  sentBy?: string | null;
  category: string;
  items: SmsItem[];
  requiredSetting?: "auto_fee_confirmation" | "auto_attendance_absence" | null;
}) {
  const { data: settings } = await admin.from("sms_settings").select("*").eq("school_id", input.schoolId).maybeSingle();
  if (!settings?.enabled) return { ok: false, disabled: true, message: "SMS is disabled by the school administrator." };
  if (input.requiredSetting && settings[input.requiredSetting] !== true) {
    return { ok: false, disabled: true, message: "This automatic SMS type is disabled." };
  }

  const normalized = new Map<string, SmsItem>();
  for (const item of input.items || []) {
    const phone = normalizeKenyanPhone(item.recipient);
    const text = String(item.message || "").trim();
    if (phone && text) normalized.set(`${phone}|${text}`, { ...item, recipient: phone, message: text.slice(0, 1000) });
  }
  let items = [...normalized.values()];
  if (!items.length) return { ok: false, message: "No valid Kenyan recipient phone numbers were found." };

  const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
  const { count: used = 0 } = await admin.from("sms_messages").select("id", { count: "exact", head: true })
    .eq("school_id", input.schoolId).in("provider_status", ["queued", "accepted", "delivered"]).gte("created_at", start.toISOString());
  const remaining = Math.max(0, Number(settings.monthly_limit || 0) - Number(used || 0));
  if (items.length > remaining) {
    return { ok: false, limitReached: true, message: `SMS limit reached. ${remaining} message${remaining === 1 ? "" : "s"} remaining this month.` };
  }

  const windowMs = Math.max(1, Number(settings.duplicate_window_minutes || 30)) * 60000;
  const bucket = Math.floor(Date.now() / windowMs);
  const prepared: Array<SmsItem & { dedupeHash: string }> = [];
  for (const item of items) {
    prepared.push({ ...item, dedupeHash: await sha256(`${input.schoolId}|${item.recipient}|${item.message}|${input.category}|${bucket}`) });
  }
  const { data: existing = [] } = await admin.from("sms_messages").select("dedupe_hash")
    .eq("school_id", input.schoolId).in("dedupe_hash", prepared.map((x) => x.dedupeHash));
  const seen = new Set(existing.map((x: any) => x.dedupe_hash));
  let skippedDuplicates = prepared.filter((x) => seen.has(x.dedupeHash)).length;
  let pending = prepared.filter((x) => !seen.has(x.dedupeHash));
  if (!pending.length) return { ok: true, accepted: 0, failed: 0, skippedDuplicates, message: "Duplicate messages were prevented." };

  // Reserve each dedupe key before contacting TalkSasa. The unique constraint prevents
  // two simultaneous requests from sending the same school message twice.
  const { data: reserved = [] } = await admin.from("sms_messages").upsert(pending.map((item) => ({
    school_id: input.schoolId,
    sent_by: input.sentBy || null,
    category: input.category,
    recipient: item.recipient,
    recipient_name: item.recipientName || null,
    student_id: item.studentId || null,
    message: item.message,
    provider: "talksasa",
    provider_status: "queued",
    dedupe_hash: item.dedupeHash,
  })), { onConflict: "school_id,dedupe_hash", ignoreDuplicates: true }).select("dedupe_hash");
  const reservedHashes = new Set(reserved.map((x: any) => x.dedupe_hash));
  skippedDuplicates += pending.filter((x) => !reservedHashes.has(x.dedupeHash)).length;
  pending = pending.filter((x) => reservedHashes.has(x.dedupeHash));
  if (!pending.length) return { ok: true, accepted: 0, failed: 0, skippedDuplicates, message: "Duplicate messages were prevented." };

  let accepted = 0, failed = 0;
  const grouped = new Map<string, typeof pending>();
  for (const item of pending) grouped.set(item.message, [...(grouped.get(item.message) || []), item]);
  for (const [message, group] of grouped) {
    let result: any;
    try { result = await sendTalkSasa(group.map((x) => x.recipient), message); }
    catch (error) { result = { accepted: false, reference: null, payload: { status: "error", message: error instanceof Error ? error.message : String(error) } }; }
    const now = new Date().toISOString();
    const status = result.accepted ? "accepted" : "failed";
    if (result.accepted) accepted += group.length; else failed += group.length;
    await admin.from("sms_messages").update({
      provider_status: status,
      provider_reference: result.reference,
      provider_response: result.payload,
      accepted_at: result.accepted ? now : null,
      failed_at: result.accepted ? null : now,
    }).eq("school_id", input.schoolId).in("dedupe_hash", group.map((item) => item.dedupeHash));
  }
  return {
    ok: failed === 0,
    accepted,
    failed,
    skippedDuplicates,
    remaining: remaining - accepted,
    message: `${accepted} message${accepted === 1 ? "" : "s"} accepted for sending${failed ? `, ${failed} failed` : ""}${skippedDuplicates ? `, ${skippedDuplicates} duplicate${skippedDuplicates === 1 ? "" : "s"} prevented` : ""}.`,
  };
}


const corsHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, message: "Use POST." }, 405);
  try {
    const body = await req.json();
    const action = ["start", "resend", "verify"].includes(body.action) ? body.action : "start";
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const secret = Deno.env.get("OTP_HASH_SECRET") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    if (action === "start") {
      const phone = normalizeKenyanPhone(body.phone);
      if (!phone) return json({ ok: false, message: "Enter a valid Kenyan phone number." }, 400);
      const { data: profiles = [] } = await admin.from("users").select("id,email,full_name").in("phone", [phone, `0${phone.slice(3)}`, `+${phone}`]).limit(1);
      const profile = profiles[0];
      if (!profile?.email) return json({ ok: false, message: "No Radari account uses that phone number." }, 404);
      const { data: recent } = await admin.from("sms_otp_challenges").select("last_sent_at").eq("phone", phone).order("last_sent_at", { ascending: false }).limit(1).maybeSingle();
      if (recent && Date.now() - new Date(recent.last_sent_at).getTime() < 60000) return json({ ok: false, message: "Please wait one minute before requesting another code." }, 429);
      const id = crypto.randomUUID();
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      await admin.from("sms_otp_challenges").insert({ id, phone, email: profile.email, purpose: "login", code_hash: await sha256(`${id}:${code}:${secret}`), signup_payload: { user_id: profile.id }, expires_at: new Date(Date.now() + 10 * 60000).toISOString() });
      const result = await sendTalkSasa([phone], `Your Radari sign-in code is ${code}. It expires in 10 minutes. Do not share this code.`);
      if (!result.accepted) { await admin.from("sms_otp_challenges").delete().eq("id", id); return json({ ok: false, message: result.payload?.message || "The sign-in SMS could not be sent." }, 502); }
      return json({ ok: true, challenge_id: id, masked_phone: `254******${phone.slice(-3)}`, message: "Sign-in code sent." });
    }

    const { data: challenge } = await admin.from("sms_otp_challenges").select("*").eq("id", String(body.challenge_id || "")).eq("purpose", "login").is("consumed_at", null).maybeSingle();
    if (!challenge) return json({ ok: false, message: "This sign-in request is invalid or already used." }, 404);
    if (action === "resend") {
      if (challenge.resend_count >= 5) return json({ ok: false, message: "Maximum resend attempts reached." }, 429);
      if (Date.now() - new Date(challenge.last_sent_at).getTime() < 60000) return json({ ok: false, message: "Please wait one minute before requesting another code." }, 429);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      const result = await sendTalkSasa([challenge.phone], `Your Radari sign-in code is ${code}. It expires in 10 minutes. Do not share this code.`);
      if (!result.accepted) return json({ ok: false, message: result.payload?.message || "The sign-in SMS could not be sent." }, 502);
      await admin.from("sms_otp_challenges").update({ code_hash: await sha256(`${challenge.id}:${code}:${secret}`), attempts: 0, resend_count: challenge.resend_count + 1, expires_at: new Date(Date.now() + 10 * 60000).toISOString(), last_sent_at: new Date().toISOString() }).eq("id", challenge.id);
      return json({ ok: true, message: "A new sign-in code was sent." });
    }

    if (new Date(challenge.expires_at).getTime() < Date.now()) return json({ ok: false, message: "The code expired. Request a new one." }, 410);
    if (challenge.attempts >= 5) return json({ ok: false, message: "Too many incorrect attempts." }, 429);
    const actual = await sha256(`${challenge.id}:${String(body.code || "")}:${secret}`);
    if (actual !== challenge.code_hash) { await admin.from("sms_otp_challenges").update({ attempts: challenge.attempts + 1 }).eq("id", challenge.id); return json({ ok: false, message: "Incorrect code." }, 400); }
    const { data: link, error } = await admin.auth.admin.generateLink({ type: "magiclink", email: challenge.email });
    if (error || !link?.properties?.hashed_token) return json({ ok: false, message: error?.message || "Could not create the sign-in session." }, 400);
    await admin.from("sms_otp_challenges").update({ verified_at: new Date().toISOString(), consumed_at: new Date().toISOString() }).eq("id", challenge.id);
    return json({ ok: true, token_hash: link.properties.hashed_token, message: "Phone verified." });
  } catch (error) {
    return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500);
  }
});
