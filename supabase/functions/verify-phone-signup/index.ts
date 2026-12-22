import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sha256 } from "../_shared/talksasa.ts";

const corsHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, message: "Use POST." }, 405);
  try {
    const { challenge_id, code, password } = await req.json();
    if (!challenge_id || !/^\d{6}$/.test(String(code || ""))) return json({ ok: false, message: "Enter the 6-digit verification code." }, 400);
    if (String(password || "").length < 8 || !/[A-Z]/.test(password) || !/\d/.test(password)) return json({ ok: false, message: "Password must have 8 characters, an uppercase letter and a number." }, 400);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: challenge } = await admin.from("sms_otp_challenges").select("*").eq("id", challenge_id).eq("purpose", "signup").is("consumed_at", null).maybeSingle();
    if (!challenge || new Date(challenge.expires_at).getTime() < Date.now()) return json({ ok: false, message: "The code expired. Request a new one." }, 410);
    if (challenge.attempts >= 5) return json({ ok: false, message: "Too many incorrect attempts. Request a new code." }, 429);
    const secret = Deno.env.get("OTP_HASH_SECRET") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const actual = await sha256(`${challenge.id}:${String(code)}:${secret}`);
    if (actual !== challenge.code_hash) {
      await admin.from("sms_otp_challenges").update({ attempts: challenge.attempts + 1 }).eq("id", challenge.id);
      return json({ ok: false, message: "Incorrect code. Check the SMS and try again.", attempts_remaining: 4 - challenge.attempts }, 400);
    }
    const payload = challenge.signup_payload || {};
    const { data: created, error } = await admin.auth.admin.createUser({ email: payload.email, password, email_confirm: true, user_metadata: payload });
    if (error || !created.user) return json({ ok: false, message: error?.message || "Could not create the account." }, 400);
    await admin.from("sms_otp_challenges").update({ verified_at: new Date().toISOString(), consumed_at: new Date().toISOString() }).eq("id", challenge.id);
    return json({ ok: true, email: payload.email, message: "Phone verified and account created." });
  } catch (error) {
    return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500);
  }
});
