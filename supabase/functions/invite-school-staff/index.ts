import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { normalizeKenyanPhone, sendTalkSasa, sha256 } from "../_shared/talksasa.ts";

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
    if (!smsResult.accepted) return json({ ok: false, message: smsResult.payload?.message || "Staff account saved, but TalkSasa did not accept the OTP." }, 502);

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
