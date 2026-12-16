---
"@ackplus/nest-auth": minor
"@ackplus/nest-auth-contracts": minor
"@ackplus/nest-auth-client": minor
"@ackplus/nest-auth-react": minor
"@ackplus/nest-auth-skill": minor
---

Contact verification (#26–#30): `registration.verification` policy (`none` / `email` / `phone` / `any` / `all`, `appliesFrom`, `sendOnSignup`); one `verification` state on login, signup, select-tenant, `/auth/me`, the 403 and client-config; verification without a session through a short-lived `verificationToken`; `mfa.requireVerifiedContactForEnrollment` also guards turning MFA on. Clients: `onVerificationRequired`, React / React Native `useVerification` + `<RequireVerification>`, Flutter `VerificationState`. Security fixes: changing an email / phone clears its verified flag; verification and MFA codes are bound to the contact they were sent to.
