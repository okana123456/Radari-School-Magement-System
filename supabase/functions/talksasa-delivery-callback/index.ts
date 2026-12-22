import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, message: "Use POST." }, 405);
  try {
    const expected = Deno.env.get("TALKSASA_DLR_SECRET") || "";
    const supplied = req.headers.get("x-webhook-secret") || new URL(req.url).searchParams.get("secret") || "";
    if (!expected || supplied !== expected) return json({ ok: false, message: "Unauthorized callback." }, 401);
    const body = await req.json();
    const reference = String(body.message_id ?? body.reference ?? body.id ?? body.data?.message_id ?? body.data?.reference ?? "").trim();
    const rawStatus = String(body.status ?? body.delivery_status ?? body.data?.status ?? "").toLowerCase();
    if (!reference) return json({ ok: false, message: "Missing provider reference." }, 400);
    const delivered = ["delivered", "success", "delivrd"].includes(rawStatus);
    const failed = ["failed", "rejected", "undelivered", "expired"].includes(rawStatus);
    if (!delivered && !failed) return json({ ok: true, message: "Status ignored until final delivery state." });
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const now = new Date().toISOString();
    const update = delivered
      ? { provider_status: "delivered", delivered_at: now, provider_response: body }
      : { provider_status: "failed", failed_at: now, provider_response: body };
    const { error } = await admin.from("sms_messages").update(update).eq("provider_reference", reference);
    if (error) return json({ ok: false, message: error.message }, 400);
    return json({ ok: true, message: delivered ? "Delivery confirmed." : "Delivery failure recorded." });
  } catch (error) {
    return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500);
  }
});
