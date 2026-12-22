RADARI TALKSASA SMS INTEGRATION

Provider: TalkSasa
Sender ID: RUDDER
Endpoint: https://bulksms.talksasa.com/api/v3/sms/send

SECURITY

The TalkSasa API key is used only inside Supabase Edge Functions. It is never placed in
index.html, browser storage, or a database table. SMS recipients are resolved on the
server after checking the signed-in user's school and role.

1. DATABASE

Run this new SQL file in the Supabase SQL editor:

  supabase/talksasa-sms-setup.sql

2. EDGE FUNCTION SECRETS

Set these in Supabase Dashboard > Edge Functions > Secrets, or with the Supabase CLI:

  supabase secrets set TALKSASA_API_URL=https://bulksms.talksasa.com/api/v3/sms/send
  supabase secrets set TALKSASA_SENDER_ID=RUDDER
  supabase secrets set TALKSASA_API_KEY=INSERT_API_KEY_HERE
  supabase secrets set OTP_HASH_SECRET=INSERT_A_LONG_RANDOM_SECRET_HERE
  supabase secrets set PUBLIC_SITE_URL=https://YOUR-RADARI-DOMAIN
  supabase secrets set TALKSASA_DLR_SECRET=INSERT_A_DIFFERENT_RANDOM_SECRET_HERE

Never commit the real API key or OTP secrets to Git.

3. DEPLOY FUNCTIONS

Deploy these functions:

  supabase functions deploy send-school-sms
  supabase functions deploy start-phone-signup --no-verify-jwt
  supabase functions deploy verify-phone-signup --no-verify-jwt
  supabase functions deploy phone-login-otp --no-verify-jwt
  supabase functions deploy staff-phone-otp --no-verify-jwt
  supabase functions deploy talksasa-delivery-callback --no-verify-jwt
  supabase functions deploy invite-school-staff
  supabase functions deploy fee-payment-callback --no-verify-jwt

The public OTP functions enforce their own OTP expiry, resend delay, attempt limit, and
one-time challenge consumption. send-school-sms and invite-school-staff require a valid
signed-in Supabase user.

4. DELIVERY CALLBACK

TalkSasa responses with status "success" are stored as "accepted". This does not mean the
handset received the message. Configure TalkSasa's delivery-report callback, if available
for the account, to:

  https://YOUR_PROJECT.supabase.co/functions/v1/talksasa-delivery-callback?secret=YOUR_DLR_SECRET

The callback upgrades accepted messages to delivered only when a final delivery status is
received. Until then, the SMS Centre deliberately shows Accepted rather than Delivered.

5. ENABLE PER SCHOOL

Sign in as school admin or headteacher, open SMS Centre > Settings, enable SMS, set the
monthly limit and duplicate window, then use Send test SMS.

FEATURES

- Phone OTP sign-up instead of confirmation-email links
- Phone OTP staff setup, resend, and password creation
- Passwordless phone-code sign-in using TalkSasa
- Fee-payment confirmations, outstanding reminders, attendance alerts, results, notices
- Individual, bulk, class-specific, and staff SMS
- Custom templates, history, accepted/delivered/failed status, provider references
- Monthly school limits, duplicate prevention, administrator enable/disable controls
- Kenyan number normalization for 07..., 01..., 7..., 1..., +254..., and 254... formats

OPERATIONAL NOTE

Existing accounts whose phone numbers were saved as 07... can still use phone-code login.
For reliable parent delivery, learner contact_phone/contact_phone2 or the linked parent's
phone must contain a valid Kenyan mobile number.
