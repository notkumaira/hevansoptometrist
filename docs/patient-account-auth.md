# Patient Account Authentication — implementation notes

The first patient-account backend increment adds optional registration, email verification, login, logout, session lookup, and password reset. It does not yet expose appointment data or link guest bookings to accounts.

## Required Netlify environment variables

- `PATIENT_SESSION_SECRET`: a long random secret used only for patient sessions. Do not reuse the staff session secret.
- `RESEND_API_KEY`: Resend API key, stored only in Netlify.
- `PATIENT_EMAIL_FROM`: verified sender, for example `H Evans Optometrist <accounts@hevansoptometrist.co.za>` after the domain is verified in Resend.

The function uses the Netlify `URL` environment variable for email links and falls back to the production site URL.

## Security and boundaries

- Patient accounts use a separate Netlify Blobs store and never use staff credentials or staff endpoints.
- Passwords are salted and hashed with Node scrypt; plaintext passwords are never stored.
- Verification and password-reset links use random, single-use tokens. Only token hashes are stored; links expire after 30 minutes.
- Registration does not create a user record. The name, email and password hash are kept in the single-use verification token record (30 minutes), and the account is created only when the link is opened. Registering someone else's address therefore cannot block the real owner from registering, and an unclicked registration simply expires. If a verified account already exists for the address, registration is silently ignored (same generic message, no email). If the verification email cannot be sent, only the token is deleted.
- Verification tokens issued before this change (which point at an existing unverified user record) keep working until they expire.
- Login for an unknown or unverified email still runs a full scrypt check, and password-reset emails are sent in the background, so response times do not reveal whether an account exists.
- Patient sessions are signed, seven-day, HttpOnly, Secure and SameSite=Strict cookies scoped to `/api/patient`.
- Password reset invalidates existing sessions.
- Login and account-email actions have a basic per-IP attempt throttle (8 per 15 minutes per action, shared helper in `netlify/functions/lib/rate-limit.mjs`). Netlify Blobs throttling is best-effort under simultaneous requests; production hardening should use an atomic rate limiter before broad public launch.
- Registration and password-reset responses avoid revealing whether an email address has an account.
- No patient endpoints return appointments in this increment. Appointment ownership and guest-booking claims require a separate reviewed implementation.
