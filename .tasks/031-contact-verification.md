---
id: 031
priority: P1
area: auth
status: fixed
package: '@ackplus/nest-auth, @ackplus/nest-auth-contracts, @ackplus/nest-auth-client, @ackplus/nest-auth-react, @ackplus/nest-auth-react-native, nest_auth_flutter'
title: 'Contact verification: session-less verification, one policy for email/phone, client state, send on signup, MFA on verified contacts (GitHub #26–#30)'
---

> **Upstream:** [#26](https://github.com/ack-solutions/nest-auth/issues/26) · [#27](https://github.com/ack-solutions/nest-auth/issues/27) · [#28](https://github.com/ack-solutions/nest-auth/issues/28) · [#29](https://github.com/ack-solutions/nest-auth/issues/29) · [#30](https://github.com/ack-solutions/nest-auth/issues/30). Fixed for 2.20.0.

## Summary

- **#26** Email and phone verification needed a signed-in user. An account waiting for approval (login blocked) could never confirm its email.
- **#27** `registration.requireVerifiedEmail` was the only rule:
  - email only;
  - turning it on blocked every existing unverified account;
  - a phone-only user under it was blocked for good (sending an email code fails with `NO_EMAIL_ADDRESS`).
- **#28** Clients learned about the rule only from a later `403 EMAIL_NOT_VERIFIED`: nothing in login, signup, `/me` or client-config.
- **#29** Signup never sent the code.
- **#30** Email / SMS MFA counted as soon as the contact existed, verified or not, so MFA could be turned on for a mistyped address. `mfa.required` users got an empty `mfaMethods` list.

## Found while fixing (security)

- `UserService.updateUser()` (and so the admin console) changing an email / phone **kept the verified flag**: the new address counted as verified.
- Verification codes weren't bound to the contact: a code sent to the old address verified a changed one.
- Email / SMS MFA codes weren't bound to the channel: an email MFA code entered with `method: 'sms'` passed and **marked the phone verified** (`markChannelVerified`).

## Where

- `auth/services/verification-policy.ts` (new): pure resolve / evaluate functions, memoised per options object.
- `auth/services/verification.service.ts`: one engine for both contacts, plus a verification token (`JwtService.generatePurposeToken`, type `contact-verification`, bound to the user and HMACs of the email / phone).
- `auth/guards/auth.guard.ts` (`checkEmailVerified` → whole policy), `core/services/nest-auth-cache.service.ts` (cached state carries the policy inputs; old entries are re-read).
- `auth/services/otp-flow.service.ts` (`bindTo`), `auth/services/mfa.service.ts` (binding, strict enrolment, usable challenge methods).
- `auth/services/auth.service.ts` (signup), `auth/services/session-token.service.ts` (response state), `user/services/user.service.ts` (contact change).
- Clients: JS `onVerificationRequired`; React `useVerification` / `RequireVerification`; RN re-exports; Flutter `VerificationState`.

## Fix

- One policy, `registration.verification.require`: `none` / `email` / `phone` / `any` / `all`, plus `appliesFrom` and `sendOnSignup`.
- `requireVerifiedEmail: true` is `email`. Combining it with `phone` / `any` / `none` throws at startup.
- Signups that could never comply are refused (`CONTACT_REQUIRED`). Existing accounts without a needed contact are reported as `missing`.
- No new table and no new event. Existing routes, codes and events are reused. Per-role policies are intentionally not built in (documented: use `guards.afterAuth`).

## Behaviour changes (documented in the 2.20.0 migration notes)

- A contact change clears the verified flag.
- Codes are bound to the contact, so codes issued before the upgrade stop working.
- A phone-only signup under the email policy is refused.
- With the option on, turning MFA on needs a verified contact.
- `mfa.required` users get their method list, and the challenge only offers channels the user can receive.
- The verification routes accept a token, and use the `verificationSend` / `verifyOtp` rate-limit buckets.

## Security review (final diff)

No exploitable issue found. Fixed from its notes:
- **API keys:** the policy check skipped API-key requests (the new state was only set on the JWT path). Before, `requireVerifiedEmail` blocked an unverified owner's key; it now applies again, with a test.
- **Stale state after verifying:** a correct email / SMS MFA code, or a provider-verified email, stamped the flag with `update()`, which the cache subscriber doesn't see. The user stayed blocked until the cache TTL. The cache is now invalidated, and the MFA response's `verification` reflects the stamp. Tested.
- **Case-only email change:** a change that only altered letter case cleared `emailVerifiedAt`. It now keeps it, matching the code binding.
- **jwt login provider (hardening):** it now also refuses `password-reset` and `contact-verification` tokens.
- **Left as is:**
  - verification route errors reach `errorHandler` with context `'signup'`, as before; the context type is public API;
  - a future `appliesFrom` exempts everyone until that date, which is what the option means.

Test infrastructure: `bootTestApp` now listens on 127.0.0.1. Supertest's per-request `listen(0)` on `::` could share a port number with another test's 127.0.0.1 mock server on macOS, so a request sometimes reached the wrong server (404 `{}`, about 1 run in 5 under parallel load).

## Verification

- `packages/nest-auth/test/integration/contact-verification.test.ts`: 38 tests.
- Mutation checks: removing the token contact binding, the code binding, the session-vs-token check, MFA binding, strict enrolment, the legacy-conflict check, `appliesFrom`, the contact-change reset, the signup contact check, the signup delivery guard, or guard enforcement each fails a test.
- Client tests: `nest-auth-client/test/client/verification-required.test.ts` (4), React guard decision tests (4 more), Flutter `test/verification_state_test.dart` (3).
