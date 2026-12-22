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

function callbackValue(items: any[] = [], name: string) {
  return items.find((x) => x.Name === name)?.Value ?? null;
}

function parseMpesaDate(value: string | number | null) {
  const s = String(value || "");
  if (!/^\d{14}$/.test(s)) return new Date().toISOString();
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+03:00`;
  return new Date(iso).toISOString();
}

function callbackAccepted(message = "Accepted") {
  return json({ ResultCode: 0, ResultDesc: message, ok: true, message });
}

function cleanAccountRef(value: string | null | undefined) {
  return String(value || "").trim();
}

function stripPrefix(account: string, prefix = "") {
  if (!prefix) return account;
  return account.toLowerCase().startsWith(prefix.toLowerCase())
    ? account.slice(prefix.length)
    : account;
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function sendFeeConfirmationSms(supabase: any, payment: any, amount: number, receipt: string | null) {
  if (!payment?.school_id || !payment?.student_id) return;
  const [{ data: student }, { data: school }, { data: templateRow }, { data: balances = [] }] = await Promise.all([
    supabase.from("students").select("id,full_name,contact_phone,contact_phone2,parent_id").eq("id", payment.student_id).maybeSingle(),
    supabase.from("schools").select("id,name").eq("id", payment.school_id).maybeSingle(),
    supabase.from("sms_templates").select("body").eq("school_id", payment.school_id).eq("category", "fee_confirmation").order("is_system", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("fee_balances").select("balance").eq("student_id", payment.student_id),
  ]);
  if (!student || !school) return;
  let phone = student.contact_phone || student.contact_phone2 || "";
  if (!phone && student.parent_id) {
    const { data: parent } = await supabase.from("users").select("phone").eq("id", student.parent_id).maybeSingle();
    phone = parent?.phone || "";
  }
  const balance = balances.reduce((sum: number, row: any) => sum + Number(row.balance || 0), 0);
  const template = templateRow?.body || "Dear parent, KSh {amount} has been received for {student}. Receipt: {receipt}. Balance: KSh {balance}. Thank you.";
  const templateValues: Record<string, string> = {
    amount: Number(amount || 0).toLocaleString("en-KE"), student: student.full_name,
    receipt: receipt || "N/A", balance: Number(balance || 0).toLocaleString("en-KE"), school: school.name,
  };
  const message = template.replace(/\{([a-z_]+)\}/gi, (_: string, key: string) => templateValues[key] ?? "");
  await sendSchoolMessages(supabase, {
    schoolId: payment.school_id, category: "fee_confirmation", requiredSetting: "auto_fee_confirmation",
    items: [{ recipient: phone, recipientName: student.full_name, studentId: student.id, message }],
  });
}

async function allocatePayment(supabase: any, payment: any, amount: number) {
  let remaining = amount;
  let allocated = 0;

  const { data:firstBalance } = await supabase
    .from("fee_balances")
    .select("id,student_id,school_id,term,year,amount_due,amount_paid,balance")
    .eq("id", payment.fee_balance_id)
    .maybeSingle();

  const balances: any[] = [];
  if (firstBalance) balances.push(firstBalance);

  const { data:otherBalances = [] } = await supabase
    .from("fee_balances")
    .select("id,student_id,school_id,term,year,amount_due,amount_paid,balance")
    .eq("student_id", payment.student_id)
    .gt("balance", 0)
    .neq("id", payment.fee_balance_id || "00000000-0000-0000-0000-000000000000")
    .order("year", { ascending: true })
    .order("term", { ascending: true });
  balances.push(...otherBalances);

  for (const bal of balances) {
    if (remaining <= 0) break;
    const dueNow = Math.max(0, Number(bal.amount_due || 0) - Number(bal.amount_paid || 0));
    if (dueNow <= 0) continue;
    const use = Math.min(remaining, dueNow);
    const newPaid = Number(bal.amount_paid || 0) + use;
    await supabase.from("fee_balances").update({ amount_paid: newPaid }).eq("id", bal.id);
    remaining -= use;
    allocated += use;
  }

  if (remaining > 0) {
    const { data:school } = await supabase
      .from("schools")
      .select("fee_auto_allocate_excess")
      .eq("id", payment.school_id)
      .maybeSingle();

    await supabase.from("fee_credits").insert({
      student_id: payment.student_id,
      school_id: payment.school_id,
      source_payment_id: payment.id,
      amount: remaining,
      remaining_amount: remaining,
      status: school?.fee_auto_allocate_excess === false ? "manual" : "open",
      notes: school?.fee_auto_allocate_excess === false
        ? "Overpayment waiting for manual allocation"
        : "Overpayment carried forward for the next fee balance",
    });
  }

  return { allocated, excess: remaining };
}

async function findManualPaybillStudent(supabase: any, shortcode: string, accountRef: string) {
  const { data:schools = [] } = await supabase
    .from("schools")
    .select("id,name,fee_paybill,fee_account_mode,fee_account_prefix")
    .eq("fee_paybill", shortcode);

  for (const school of schools) {
    const stripped = stripPrefix(accountRef, school.fee_account_prefix || "");
    let query = supabase
      .from("students")
      .select("id,school_id,full_name,admission_number")
      .eq("school_id", school.id)
      .eq("admission_number", stripped)
      .maybeSingle();

    let { data:student } = await query;
    if (!student && isUuid(stripped)) {
      const byId = await supabase
        .from("students")
        .select("id,school_id,full_name,admission_number")
        .eq("school_id", school.id)
        .eq("id", stripped)
        .maybeSingle();
      student = byId.data;
    }

    if (student) return { school, student, normalizedAccount: stripped };
  }

  return { school: schools[0] || null, student: null, normalizedAccount: accountRef };
}

async function firstOpenBalance(supabase: any, studentId: string) {
  const { data } = await supabase
    .from("fee_balances")
    .select("id,student_id,school_id,term,year,amount_due,amount_paid,balance")
    .eq("student_id", studentId)
    .gt("balance", 0)
    .order("year", { ascending: true })
    .order("term", { ascending: true })
    .limit(1)
    .maybeSingle();
  return data || null;
}

async function handleManualPaybillCallback(supabase: any, body: any) {
  const receipt = body.TransID || body.trans_id || body.TransactionID;
  const shortcode = String(body.BusinessShortCode || body.BusinessShortcode || body.ShortCode || "");
  const accountRef = cleanAccountRef(body.BillRefNumber || body.AccountReference || body.bill_ref_number);
  const amount = Number(body.TransAmount || body.Amount || 0);
  const phone = body.MSISDN || body.PhoneNumber || body.phone;
  const transactionDate = parseMpesaDate(body.TransTime || body.TransactionDate || null);

  if (!receipt) return callbackAccepted("Missing receipt accepted for review");

  const { data:existing } = await supabase
    .from("mpesa_payments")
    .select("id,allocation_status")
    .eq("mpesa_ref", receipt)
    .maybeSingle();
  if (existing) return callbackAccepted("Duplicate receipt ignored");

  const match = await findManualPaybillStudent(supabase, shortcode, accountRef);

  if (!match.student) {
    await supabase.from("mpesa_payments").insert({
      school_id: match.school?.id || null,
      mpesa_ref: receipt,
      amount,
      phone_number: phone ? String(phone) : null,
      payment_date: transactionDate,
      account_reference: accountRef,
      status: "completed",
      allocation_status: "unmatched",
      result_code: "0",
      result_description: `Manual Paybill received but account reference ${accountRef || "(blank)"} did not match a learner.`,
      raw_callback: body,
    });
    return callbackAccepted("Payment received but unmatched");
  }

  const balance = await firstOpenBalance(supabase, match.student.id);
  const { data:payment, error:insertError } = await supabase
    .from("mpesa_payments")
    .insert({
      student_id: match.student.id,
      school_id: match.student.school_id,
      fee_balance_id: balance?.id || null,
      mpesa_ref: receipt,
      amount,
      phone_number: phone ? String(phone) : null,
      payment_date: transactionDate,
      account_reference: accountRef,
      status: "completed",
      allocation_status: "pending",
      result_code: "0",
      result_description: "Manual Paybill payment received",
      raw_callback: body,
    })
    .select("*")
    .single();

  if (insertError || !payment) return callbackAccepted("Payment received; insert failed for review");

  const allocation = await allocatePayment(supabase, payment, amount);
  await supabase.from("mpesa_payments").update({
    allocation_status: allocation.excess > 0 ? "allocated_with_credit" : "allocated",
    excess_amount: allocation.excess,
    result_description: allocation.allocated > 0
      ? "Manual Paybill payment allocated"
      : "Manual Paybill payment saved as credit",
  }).eq("id", payment.id);

  await sendFeeConfirmationSms(supabase, payment, amount, receipt);

  return callbackAccepted("Manual Paybill payment allocated");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, message: "Use POST" }, 405);

  try {
    const body = await req.json();
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    if (body?.TransID || body?.BillRefNumber || body?.BusinessShortCode) {
      return await handleManualPaybillCallback(supabase, body);
    }

    const cb = body?.Body?.stkCallback || body?.stkCallback || {};
    const checkout = cb.CheckoutRequestID;
    const resultCode = String(cb.ResultCode ?? "");
    const resultDescription = cb.ResultDesc || cb.ResultDescription || "";
    const items = cb.CallbackMetadata?.Item || [];
    const amount = Number(callbackValue(items, "Amount") || 0);
    const receipt = callbackValue(items, "MpesaReceiptNumber");
    const transactionDate = callbackValue(items, "TransactionDate");
    const phone = callbackValue(items, "PhoneNumber");

    if (!checkout) return json({ ok: false, message: "Missing CheckoutRequestID" }, 400);

    const { data:payment } = await supabase
      .from("mpesa_payments")
      .select("*")
      .eq("checkout_request_id", checkout)
      .maybeSingle();

    if (!payment) return json({ ok: true, message: "Payment record not found yet; callback accepted." });

    if (resultCode !== "0") {
      await supabase.from("mpesa_payments").update({
        status: "failed",
        allocation_status: "failed",
        result_code: resultCode,
        result_description: resultDescription,
        raw_callback: body,
      }).eq("id", payment.id);
      return json({ ok: true, message: "Failed payment recorded." });
    }

    const allocation = await allocatePayment(supabase, payment, amount);

    await supabase.from("mpesa_payments").update({
      mpesa_ref: receipt,
      amount,
      phone_number: phone ? String(phone) : payment.phone_number,
      payment_date: parseMpesaDate(transactionDate),
      status: "completed",
      allocation_status: allocation.excess > 0 ? "allocated_with_credit" : "allocated",
      result_code: resultCode,
      result_description: resultDescription || "Success",
      excess_amount: allocation.excess,
      raw_callback: body,
    }).eq("id", payment.id);

    await sendFeeConfirmationSms(supabase, payment, amount, receipt ? String(receipt) : null);

    return json({ ok: true, message: "Fee payment allocated.", allocation });
  } catch (error) {
    return json({ ok: false, message: error?.message || String(error) }, 500);
  }
});
