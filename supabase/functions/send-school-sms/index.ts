import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { normalizeKenyanPhone, sendSchoolMessages, type SmsItem } from "../_shared/talksasa.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, prefer",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
const splitList = (value: unknown) => String(value || "").split(",").map((x) => x.trim()).filter(Boolean);
const text = (value: unknown) => String(value ?? "").trim();
const money = (value: unknown) => Number(value || 0).toLocaleString("en-KE", { maximumFractionDigits: 0 });

function renderTemplate(template: string, values: Record<string, unknown>) {
  return template.replace(/\{([a-z_]+)\}/gi, (_, key) => String(values[key] ?? ""));
}

function studentPhone(student: any, parentPhones: Map<string, string>) {
  return normalizeKenyanPhone(student.contact_phone || student.contact_phone2 || parentPhones.get(student.parent_id));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, message: "Use POST." }, 405);
  try {
    const jwt = (req.headers.get("Authorization") || "").replace("Bearer ", "").trim();
    if (!jwt) return json({ ok: false, message: "Please sign in again." }, 401);
    const body = await req.json();
    const url = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(url, serviceKey);
    const { data: authData } = await admin.auth.getUser(jwt);
    const authUser = authData?.user;
    if (!authUser) return json({ ok: false, message: "Your session expired." }, 401);
    const { data: profile } = await admin.from("users").select("id,school_id,role,full_name,phone").eq("id", authUser.id).maybeSingle();
    if (!profile?.school_id) return json({ ok: false, message: "Account is not linked to a school." }, 403);
    const { data: school } = await admin.from("schools").select("id,name,type").eq("id", profile.school_id).maybeSingle();
    if (!school) return json({ ok: false, message: "School not found." }, 404);

    const category = text(body.category || "custom").toLowerCase();
    const adminRoles = ["admin", "headteacher"];
    const financeCategories = ["fee_confirmation", "fee_reminder", "individual", "test"];
    const teacherCategories = ["attendance", "results", "class", "individual", "announcement"];
    if (!adminRoles.includes(profile.role) && profile.role === "finance" && !financeCategories.includes(category)) return json({ ok: false, message: "Finance users can only send fee and individual messages." }, 403);
    if (!adminRoles.includes(profile.role) && profile.role === "teacher" && !teacherCategories.includes(category)) return json({ ok: false, message: "Teachers can only message their assigned learners." }, 403);
    if (!adminRoles.includes(profile.role) && !["finance", "teacher"].includes(profile.role)) return json({ ok: false, message: "You are not allowed to send school SMS." }, 403);

    let allowedGrades: string[] | null = null;
    const individualTeacherWorkspace = String(school.type || "").toLowerCase().includes("individual");
    if (profile.role === "teacher" && !individualTeacherWorkspace) {
      const { data: teacher } = await admin.from("teachers").select("classes_taught,class_teacher_grade").eq("school_id", school.id).eq("user_id", profile.id).maybeSingle();
      allowedGrades = [...new Set([...splitList(teacher?.classes_taught), teacher?.class_teacher_grade].filter(Boolean))];
      if (!allowedGrades.length) return json({ ok: false, message: "Ask the school administrator to assign at least one class before sending messages." }, 403);
    }

    const grade = text(body.grade);
    const stream = text(body.stream);
    if (allowedGrades && grade && !allowedGrades.includes(grade)) return json({ ok: false, message: "That class is not assigned to you." }, 403);
    const requestedStudentIds = Array.isArray(body.student_ids) ? body.student_ids.map(text).filter(Boolean) : [];

    let template = text(body.message);
    if (body.template_id) {
      const { data: selectedTemplate } = await admin.from("sms_templates").select("body").eq("id", body.template_id).eq("school_id", school.id).maybeSingle();
      if (selectedTemplate?.body) template = selectedTemplate.body;
    }
    if (!template) {
      const { data: defaultTemplate } = await admin.from("sms_templates").select("body").eq("school_id", school.id).eq("category", category).order("is_system", { ascending: false }).limit(1).maybeSingle();
      template = defaultTemplate?.body || "";
    }
    if (!template && category !== "test") return json({ ok: false, message: "Enter a message or choose a template." }, 400);

    if (category === "test") {
      if (!adminRoles.includes(profile.role)) return json({ ok: false, message: "Only an administrator can send a test SMS." }, 403);
      const recipient = normalizeKenyanPhone(body.recipient || profile.phone);
      if (!recipient) return json({ ok: false, message: "Enter a valid Kenyan test phone number." }, 400);
      const result = await sendSchoolMessages(admin, { schoolId: school.id, sentBy: profile.id, category, items: [{ recipient, recipientName: profile.full_name, message: template || `Radari test SMS from ${school.name}. Messaging is connected.` }] });
      return json(result, result.ok ? 200 : 400);
    }

    if (category === "staff_announcement") {
      if (!adminRoles.includes(profile.role)) return json({ ok: false, message: "Only an administrator can message all staff." }, 403);
      const { data: staff = [] } = await admin.from("teachers").select("id,full_name,phone").eq("school_id", school.id).eq("employment_status", "active");
      const items = staff.map((person: any) => ({ recipient: person.phone, recipientName: person.full_name, message: renderTemplate(template, { school: school.name, message: text(body.announcement || body.message) }) }));
      const result = await sendSchoolMessages(admin, { schoolId: school.id, sentBy: profile.id, category, items });
      return json(result, result.ok ? 200 : 400);
    }

    let studentsQuery = admin.from("students").select("id,full_name,grade,stream,parent_id,contact_phone,contact_phone2,admission_number").eq("school_id", school.id);
    if (grade) studentsQuery = studentsQuery.eq("grade", grade);
    if (stream) studentsQuery = studentsQuery.eq("stream", stream);
    if (requestedStudentIds.length) studentsQuery = studentsQuery.in("id", requestedStudentIds);
    if (allowedGrades) studentsQuery = studentsQuery.in("grade", allowedGrades);
    let { data: students = [] } = await studentsQuery.order("full_name");

    if (category === "attendance" && !requestedStudentIds.length) {
      const date = text(body.date) || new Date().toISOString().slice(0, 10);
      const { data: attendance = [] } = await admin.from("student_attendance").select("student_id,status").eq("school_id", school.id).eq("date", date).in("status", ["absent", "late"]);
      const statusByStudent = new Map(attendance.map((a: any) => [a.student_id, a.status]));
      students = students.filter((student: any) => statusByStudent.has(student.id));
      body._attendance_status = Object.fromEntries(statusByStudent);
    }

    const parentIds = [...new Set(students.map((s: any) => s.parent_id).filter(Boolean))];
    const parentPhones = new Map<string, string>();
    if (parentIds.length) {
      const { data: parents = [] } = await admin.from("users").select("id,phone").in("id", parentIds);
      parents.forEach((p: any) => parentPhones.set(p.id, p.phone));
    }

    const balancesByStudent = new Map<string, number>();
    if (["fee_reminder", "fee_confirmation"].includes(category)) {
      const ids = students.map((s: any) => s.id);
      if (ids.length) {
        const { data: balances = [] } = await admin.from("fee_balances").select("student_id,balance").in("student_id", ids).gt("balance", 0);
        balances.forEach((b: any) => balancesByStudent.set(b.student_id, (balancesByStudent.get(b.student_id) || 0) + Number(b.balance || 0)));
      }
      if (category === "fee_reminder") students = students.filter((s: any) => (balancesByStudent.get(s.id) || 0) > 0);
    }

    const resultByStudent = new Map<string, number>();
    const term = Number(body.term || 1), year = Number(body.year || new Date().getFullYear());
    if (category === "results") {
      const ids = students.map((s: any) => s.id);
      if (ids.length) {
        const { data: scores = [] } = await admin.from("assessments").select("student_id,weighted_score").in("student_id", ids).eq("term", term).eq("year", year).not("weighted_score", "is", null);
        const grouped = new Map<string, number[]>();
        scores.forEach((a: any) => grouped.set(a.student_id, [...(grouped.get(a.student_id) || []), Number(a.weighted_score)]));
        grouped.forEach((values, id) => resultByStudent.set(id, Math.round(values.reduce((a, b) => a + b, 0) / values.length * 10) / 10));
      }
      students = students.filter((s: any) => resultByStudent.has(s.id));
    }

    const context = body.context || {};
    const items: SmsItem[] = students.map((student: any) => ({
      recipient: studentPhone(student, parentPhones) || "",
      recipientName: student.full_name,
      studentId: student.id,
      message: renderTemplate(template, {
        student: student.full_name,
        school: school.name,
        grade: student.grade,
        stream: student.stream,
        balance: money(context.balance ?? balancesByStudent.get(student.id) ?? 0),
        amount: money(context.amount),
        receipt: context.receipt || "",
        status: context.status || body._attendance_status?.[student.id] || "absent",
        date: context.date || body.date || new Date().toLocaleDateString("en-GB"),
        score: context.score ?? resultByStudent.get(student.id) ?? "",
        term,
        year,
        message: text(body.announcement || body.message),
      }),
    }));
    const validCount = items.filter((x) => normalizeKenyanPhone(x.recipient)).length;
    if (!validCount) return json({ ok: false, message: "No selected learners have a valid parent phone number." }, 400);
    const requiredSetting = category === "attendance" && body.automatic
      ? "auto_attendance_absence"
      : category === "fee_confirmation" && body.automatic ? "auto_fee_confirmation" : null;
    const result = await sendSchoolMessages(admin, { schoolId: school.id, sentBy: profile.id, category, items, requiredSetting });
    return json(result, result.ok ? 200 : 400);
  } catch (error) {
    return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500);
  }
});
