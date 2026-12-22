import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sendTalkSasa, sha256 } from "../_shared/talksasa.ts";

const corsHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, message: "Use POST." }, 405);
  try {
    const body = await req.json();
    const challengeId = String(body.challenge_id || "").trim();
    const action = body.action === "resend" ? "resend" : "verify";
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: challenge } = await admin.from("sms_otp_challenges").select("*").eq("id", challengeId).eq("purpose", "staff_invite").is("consumed_at", null).maybeSingle();
    if (!challenge) return json({ ok: false, message: "This staff setup request is invalid or already used." }, 404);
    const secret = Deno.env.get("OTP_HASH_SECRET") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    if (action === "resend") {
      if (challenge.resend_count >= 5) return json({ ok: false, message: "Maximum resend attempts reached. Ask the school administrator to invite you again." }, 429);
      if (Date.now() - new Date(challenge.last_sent_at).getTime() < 60000) return json({ ok: false, message: "Please wait one minute before requesting another code." }, 429);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      const result = await sendTalkSasa([challenge.phone], `Your Radari staff setup code is ${code}. It expires in 10 minutes. Do not share this code.`);
      if (!result.accepted) return json({ ok: false, message: result.payload?.message || "TalkSasa did not accept the OTP." }, 502);
      await admin.from("sms_otp_challenges").update({ code_hash: await sha256(`${challenge.id}:${code}:${secret}`), attempts: 0, resend_count: challenge.resend_count + 1, expires_at: new Date(Date.now() + 10 * 60000).toISOString(), last_sent_at: new Date().toISOString() }).eq("id", challenge.id);
      return json({ ok: true, message: "A new setup code was sent." });
    }

    const code = String(body.code || "");
    const password = String(body.password || "");
    if (!/^\d{6}$/.test(code)) return json({ ok: false, message: "Enter the 6-digit code." }, 400);
    if (password.length < 8 || !/[A-Z]/.test(password) || !/\d/.test(password)) return json({ ok: false, message: "Password must have 8 characters, an uppercase letter and a number." }, 400);
    if (new Date(challenge.expires_at).getTime() < Date.now()) return json({ ok: false, message: "The code expired. Request a new one." }, 410);
    if (challenge.attempts >= 5) return json({ ok: false, message: "Too many incorrect attempts. Request a new code." }, 429);
    const actual = await sha256(`${challenge.id}:${code}:${secret}`);
    if (actual !== challenge.code_hash) {
      await admin.from("sms_otp_challenges").update({ attempts: challenge.attempts + 1 }).eq("id", challenge.id);
      return json({ ok: false, message: "Incorrect code. Check the SMS and try again." }, 400);
    }
    const userId = challenge.signup_payload?.user_id;
    if (!userId) return json({ ok: false, message: "The staff account is missing from this request." }, 400);
    const { error } = await admin.auth.admin.updateUserById(userId, { password });
    if (error) return json({ ok: false, message: error.message }, 400);
    await admin.from("sms_otp_challenges").update({ verified_at: new Date().toISOString(), consumed_at: new Date().toISOString() }).eq("id", challenge.id);
    return json({ ok: true, email: challenge.email, message: "Phone verified and password created." });
  } catch (error) {
    return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500);
  }
});
