import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { normalizeKenyanPhone, sendTalkSasa, sha256 } from "../_shared/talksasa.ts";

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
