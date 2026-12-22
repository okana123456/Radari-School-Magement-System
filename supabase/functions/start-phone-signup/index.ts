import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { normalizeKenyanPhone, sendTalkSasa, sha256 } from "../_shared/talksasa.ts";

const corsHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
const clean = (v: unknown) => String(v || "").trim();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, message: "Use POST." }, 405);
  try {
    const body = await req.json();
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const secret = Deno.env.get("OTP_HASH_SECRET") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    if (body.challenge_id) {
      const { data: challenge } = await admin.from("sms_otp_challenges").select("*").eq("id", clean(body.challenge_id)).eq("purpose", "signup").is("consumed_at", null).maybeSingle();
      if (!challenge) return json({ ok: false, message: "That verification request has expired. Start again." }, 404);
      if (challenge.resend_count >= 5) return json({ ok: false, message: "Maximum resend attempts reached. Start again later." }, 429);
      if (Date.now() - new Date(challenge.last_sent_at).getTime() < 60000) return json({ ok: false, message: "Please wait one minute before requesting another code." }, 429);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      const result = await sendTalkSasa([challenge.phone], `Your Radari verification code is ${code}. It expires in 10 minutes. Do not share this code.`);
      if (!result.accepted) return json({ ok: false, message: result.payload?.message || "The verification SMS could not be sent." }, 502);
      await admin.from("sms_otp_challenges").update({ code_hash: await sha256(`${challenge.id}:${code}:${secret}`), attempts: 0, resend_count: challenge.resend_count + 1, expires_at: new Date(Date.now() + 10 * 60000).toISOString(), last_sent_at: new Date().toISOString() }).eq("id", challenge.id);
      return json({ ok: true, challenge_id: challenge.id, masked_phone: `254******${challenge.phone.slice(-3)}`, message: "A new code was sent." });
    }

    const phone = normalizeKenyanPhone(body.phone);
    const email = clean(body.email).toLowerCase();
    const fullName = clean(body.full_name);
    const signupType = ["join_school", "school_owner", "individual_teacher"].includes(clean(body.signup_type)) ? clean(body.signup_type) : "join_school";
    const schoolCode = clean(body.school_code);
    const schoolName = clean(body.school_name);
    if (!phone) return json({ ok: false, message: "Enter a valid Kenyan phone number." }, 400);
    if (!/^\S+@\S+\.\S+$/.test(email)) return json({ ok: false, message: "Enter a valid email address." }, 400);
    if (!fullName) return json({ ok: false, message: "Enter your full name." }, 400);
    if (signupType === "join_school") {
      const { data: school } = await admin.from("schools").select("id").eq("school_code", schoolCode).maybeSingle();
      if (!school) return json({ ok: false, message: "That school code is not recognised." }, 400);
    } else if (!schoolName) return json({ ok: false, message: "Enter the school or workspace name." }, 400);
    const [{ data: byEmail }, { data: byPhone }] = await Promise.all([
      admin.from("users").select("id").eq("email", email).limit(1),
      admin.from("users").select("id").in("phone", [phone, `0${phone.slice(3)}`, `+${phone}`]).limit(1),
    ]);
    if (byEmail?.length || byPhone?.length) return json({ ok: false, message: "An account already uses that email or phone. Sign in or reset your password." }, 409);

    const { data: recent } = await admin.from("sms_otp_challenges").select("last_sent_at").eq("phone", phone).order("last_sent_at", { ascending: false }).limit(1).maybeSingle();
    if (recent && Date.now() - new Date(recent.last_sent_at).getTime() < 60000) return json({ ok: false, message: "Please wait one minute before requesting another code." }, 429);

    const id = crypto.randomUUID();
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    const role = signupType === "school_owner" ? "admin" : signupType === "individual_teacher" ? "teacher" : "parent";
    const payload = { full_name: fullName, phone, email, school_code: schoolCode, school_name: schoolName, signup_type: signupType, role };
    await admin.from("sms_otp_challenges").insert({ id, phone, email, purpose: "signup", code_hash: await sha256(`${id}:${code}:${secret}`), signup_payload: payload, expires_at: new Date(Date.now() + 10 * 60000).toISOString() });
    const result = await sendTalkSasa([phone], `Your Radari verification code is ${code}. It expires in 10 minutes. Do not share this code.`);
    if (!result.accepted) {
      await admin.from("sms_otp_challenges").delete().eq("id", id);
      return json({ ok: false, message: result.payload?.message || "The verification SMS could not be sent." }, 502);
    }
    return json({ ok: true, challenge_id: id, masked_phone: `254******${phone.slice(-3)}`, expires_in: 600, message: "Verification code sent." });
  } catch (error) {
    return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500);
  }
});
