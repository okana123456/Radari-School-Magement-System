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


const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, prefer",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function cleanText(value: unknown) {
  return String(value || "").trim();
}

function cleanList(value: unknown) {
  if (Array.isArray(value)) return value.map((v) => cleanText(v)).filter(Boolean).join(", ");
  return cleanText(value);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, message: "Use POST." }, 405);

  try {
    const authHeader = req.headers.get("Authorization") || "";
    const jwt = authHeader.replace("Bearer ", "").trim();
    if (!jwt) return json({ ok: false, message: "Please sign in again before inviting staff." }, 401);

    const body = await req.json();
    const email = cleanText(body.email).toLowerCase();
    const full_name = cleanText(body.full_name);
    const phone = normalizeKenyanPhone(body.phone);
    const role = ["teacher", "finance", "headteacher", "admin"].includes(cleanText(body.role)) ? cleanText(body.role) : "teacher";
    const tsc_number = cleanText(body.tsc_number);
    const qualification = cleanText(body.qualification);
    const specialisation = cleanText(body.specialisation);
    const date_joined = cleanText(body.date_joined) || null;
    const subjects_taught = cleanList(body.subjects_taught);
    const classes_taught = cleanList(body.classes_taught);
    const streams_taught = cleanText(body.streams_taught);
    const is_class_teacher = body.is_class_teacher === true || body.is_class_teacher === "true" || body.is_class_teacher === "on";
    const class_teacher_grade = cleanText(body.class_teacher_grade);
    const class_teacher_stream = cleanText(body.class_teacher_stream);

    if (!email || !full_name || !phone) {
      return json({ ok: false, message: "Enter the staff name, email address, and a valid Kenyan phone number." }, 400);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(supabaseUrl, serviceKey);

    const { data: callerRes, error: callerErr } = await admin.auth.getUser(jwt);
    const caller = callerRes?.user;
    if (callerErr || !caller) return json({ ok: false, message: "Your session expired. Please sign in again." }, 401);

    const { data: callerProfile, error: profileErr } = await admin
      .from("users")
      .select("id,school_id,role,email")
      .eq("id", caller.id)
      .maybeSingle();
    if (profileErr || !callerProfile?.school_id) {
      return json({ ok: false, message: "Your account is not linked to a school." }, 403);
    }
    if (!["admin", "headteacher"].includes(callerProfile.role)) {
      return json({ ok: false, message: "Only the school admin or head teacher can invite staff." }, 403);
    }

    const { data: school } = await admin
      .from("schools")
      .select("id,name,school_code")
      .eq("id", callerProfile.school_id)
      .maybeSingle();
    if (!school) return json({ ok: false, message: "School not found." }, 404);

    const metadata = {
      full_name,
      phone,
      role,
      school_id: school.id,
      school_code: school.school_code,
      invited_by: callerProfile.email,
    };

    const { data: existingProfile } = await admin.from("users").select("id,school_id,phone").eq("email", email).maybeSingle();
    if (existingProfile && existingProfile.school_id !== school.id) return json({ ok: false, message: "That email belongs to an account in another school." }, 409);
    if (existingProfile?.phone && normalizeKenyanPhone(existingProfile.phone) !== phone) return json({ ok: false, message: "That existing account uses a different phone number. Ask the account holder or Radari support to update it." }, 409);
    let invitedUserId = existingProfile?.id || null;
    if (!invitedUserId) {
      const temporaryPassword = `${crypto.randomUUID()}Aa1!`;
      const { data: created, error: createErr } = await admin.auth.admin.createUser({ email, password: temporaryPassword, email_confirm: true, user_metadata: metadata });
      if (createErr || !created.user) return json({ ok: false, message: createErr?.message || "Could not create the staff account." }, 400);
      invitedUserId = created.user.id;
    }
    if (invitedUserId) {
      await admin.from("users").upsert({
        id: invitedUserId,
        email,
        full_name,
        phone,
        role,
        school_id: school.id,
      }, { onConflict: "id" });
    }

    const teacherRecord = {
      school_id: school.id,
      user_id: invitedUserId,
      full_name,
      email,
      phone,
      tsc_number: tsc_number || null,
      qualification: qualification || null,
      specialisation: specialisation || null,
      system_role: role,
      subjects_taught: subjects_taught || null,
      classes_taught: classes_taught || null,
      streams_taught: streams_taught || null,
      is_class_teacher,
      class_teacher_grade: is_class_teacher ? class_teacher_grade || null : null,
      class_teacher_stream: is_class_teacher ? class_teacher_stream || null : null,
      date_joined,
      employment_status: "active",
    };

    const { data: existingTeacher } = await admin
      .from("teachers")
      .select("id")
      .eq("school_id", school.id)
      .eq("email", email)
      .maybeSingle();
    const teacherQuery = existingTeacher?.id
      ? admin.from("teachers").update(teacherRecord).eq("id", existingTeacher.id)
      : admin.from("teachers").insert(teacherRecord);
    const { error: teacherErr } = await teacherQuery;
    if (teacherErr) return json({ ok: false, message: teacherErr.message }, 400);

    const challengeId = crypto.randomUUID();
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    const secret = Deno.env.get("OTP_HASH_SECRET") || serviceKey;
    await admin.from("sms_otp_challenges").insert({
      id: challengeId, phone, email, purpose: "staff_invite",
      code_hash: await sha256(`${challengeId}:${code}:${secret}`),
      signup_payload: { user_id: invitedUserId, email, full_name, school_id: school.id },
      expires_at: new Date(Date.now() + 10 * 60000).toISOString(),
    });
    const siteUrl = Deno.env.get("PUBLIC_SITE_URL") || req.headers.get("origin") || "";
    const setupUrl = `${siteUrl.replace(/\/$/, "")}/#staff-otp?challenge=${challengeId}`;
    const smsResult = await sendTalkSasa([phone], `Welcome to ${school.name} on Radari. Your setup code is ${code}. Open ${setupUrl} to create your password. Code expires in 10 minutes.`);
    if (!smsResult.accepted) return json({ ok: false, message: smsResult.payload?.message || "Staff account saved, but the setup SMS could not be sent." }, 502);

    return json({
      ok: true,
      message: "Staff account created and a setup OTP was sent by SMS.",
      school: school.name,
      user_id: invitedUserId,
      challenge_id: challengeId,
      masked_phone: `254******${phone.slice(-3)}`,
    });
  } catch (error) {
    return json({ ok: false, message: error instanceof Error ? error.message : "Invitation failed." }, 500);
  }
});
