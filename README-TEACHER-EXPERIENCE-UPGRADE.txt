RADARI TEACHER EXPERIENCE UPGRADE

Included in this build:

- Invitation-first staff access. Public school-code signup creates parent accounts only.
- Password visibility, remembered email, magic-link login and optional SMS OTP login.
- First-login teacher setup with preferred class and stream.
- A Today dashboard with direct attendance, grading, lesson-plan and assignment actions.
- Attendance defaults, mark-everyone-present, progress, autosave and offline queue.
- Grading preferences, local drafts, Excel paste, keyboard navigation and offline queue.
- Lesson-plan duplication and supported-browser voice typing.
- Two trusted teacher devices, self-service device removal and in-app quick help.
- Improved PWA shell caching, offline status and home-screen shortcuts.

DEPLOYMENT CHECKLIST

1. Run supabase/signup-workspace-setup.sql in the Supabase SQL editor.
2. Run supabase/teacher-experience-setup.sql for trusted-device self service.
3. Run supabase/teacher-experience-analytics-setup.sql for teacher journey analytics.
4. Deploy the invite-school-staff Edge Function if it is not already deployed.
5. In Supabase Authentication, enable email magic links.
6. SMS OTP is optional. Configure a supported SMS provider in Supabase Authentication
   before advertising phone-code login to teachers.
7. Deploy index.html, sw.js, manifest.webmanifest and the icon/assets folders together.
8. Test with a newly invited teacher, an existing teacher, and an individual teacher.

WhatsApp support opens a pre-filled conversation. Sending messages still requires the
teacher to confirm the message in WhatsApp; no WhatsApp Business credentials are stored
in the browser.
