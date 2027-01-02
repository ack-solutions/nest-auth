# Email / phone + password

Email + password works with the base setup; nothing needs enabling.

## Backend options

All optional. Add only what the request needs.

```ts
import type { IAuthModuleOptions } from '@ackplus/nest-auth';

export const passwordAuth: Partial<IAuthModuleOptions> = {
  phoneAuth: { enabled: true },             // phone + password login (off by default)
  registration: {
    enabled: true,                          // false = no public signup
    requireInvitation: false,               // true = no self-signup by any method (403 INVITATION_REQUIRED); accounts only by invitation
    autoLoginAfterSignup: true,
    // Contact-verification policy (2.20.0): the user can sign in, but every guarded
    // route answers 403 until it's met. 'none' | 'email' | 'phone' | 'any' | 'all'.
    verification: { require: 'email', appliesFrom: '2027-01-01', sendOnSignup: true },
  },
  password: {
    policy: { enabled: true, minLength: 10, blockCommonPasswords: true },
  },
};
```

Passwords are hashed with argon2. Custom hashing, breached-password checks and disposable-email blocking are in `security.md`.

## Client calls

`auth` is the `AuthClient`. In React the same functions are on `useNestAuth()`; over plain HTTP see `rest-api.md`.

```ts
import { AuthClient } from '@ackplus/nest-auth-client';

export async function passwordFlows(auth: AuthClient) {
  // Extra keys are sent along; the backend app decides what to do with them (see backend-setup.md).
  await auth.signup({ email: 'a@b.com', password: 'S3cure-pass!', firstName: 'Ada' });

  const res = await auth.login({
    providerName: 'email',
    credentials: { email: 'a@b.com', password: 'S3cure-pass!' },
    rememberMe: true,
  });
  if (res.isRequiresMfa) { /* MFA step, see mfa.md */ }
  if (res.mustChangePassword) { /* route to change-password */ }

  await auth.login({ providerName: 'phone', credentials: { phone: '+15551234567', password: 'S3cure-pass!' } });

  await auth.logout();
}
```

## Email / phone verification

```ts
import { AuthClient } from '@ackplus/nest-auth-client';

export async function verifyEmail(auth: AuthClient, code: string) {
  await auth.sendEmailVerification();   // emits EMAIL_VERIFICATION_REQUESTED
  await auth.verifyEmail({ code });
}
```

Phone: `sendPhoneVerification()` / `verifyPhone({ code })`. A link-based flow is also possible: put the code in a URL in your email and call `verifyEmail` from the page it opens.

Verification is optional unless a policy is set: `registration.verification.require` (or the older `requireVerifiedEmail: true`, which means `email`). Rules to keep in mind:

- An unverified user can still sign in, but every guarded route answers `403 EMAIL_NOT_VERIFIED` (email policy) or `VERIFICATION_REQUIRED` (`phone` / `any` / `all`). Library verification / logout / me / refresh / MFA routes and `@SkipEmailVerification()` routes stay open.
- Login, signup, `select-tenant` and `/auth/me` return `verification: { required, policy, pending, missing }`. Route on `required`; ask for a `missing` contact in your own `@SkipEmailVerification()` route.
- `appliesFrom` spares accounts created before that date. Use it when turning the policy on for a live app.
- A signup that could never meet the policy answers `400 CONTACT_REQUIRED`. `requireVerifiedEmail: true` together with `require: 'phone' | 'any' | 'none'` fails at startup.
- `sendOnSignup: true` sends the codes at signup. A delivery failure never fails the signup.
- Without a session (signup with `autoLoginAfterSignup: false`, or an account waiting for approval), use a verification token, never a user id from the request. Signup returns `verification.verificationToken`, or your server calls `verificationService.issueVerificationToken(userId)` after its own check. The client sends `{ verificationToken }` (plus `code` on verify) to the same four routes. Server code can call `verificationService.sendVerificationCode(userId, 'email' | 'phone')` / `confirmVerificationCode(userId, contact, code)` directly.
- Codes and tokens are bound to the email / phone they were issued for. `UserService.updateUser()` changing a contact clears its verified flag.
- `mfa.requireVerifiedContactForEnrollment: true` also refuses turning MFA on unless the email / phone (or an authenticator) is verified. Users who already have MFA on are unaffected.

## Forgot / reset password

Request a code, exchange it for a reset token, set the new password.

```ts
import { AuthClient } from '@ackplus/nest-auth-client';

export async function resetPassword(auth: AuthClient, email: string, code: string, newPassword: string) {
  await auth.forgotPassword({ email });                       // emits PASSWORD_RESET_REQUESTED
  const { resetToken } = await auth.verifyForgotPasswordOtp({ email, code });
  await auth.resetPassword({ token: resetToken as string, newPassword });
}

export async function changePassword(auth: AuthClient, currentPassword: string, newPassword: string) {
  await auth.changePassword({ currentPassword, newPassword });
}
```

`forgotPassword` answers the same way whether or not the account exists, so the UI should not say which emails are registered. Phone reset works the same with `{ phone }`.

## Invitations

`POST /auth/invite` (`{ email? , phone?, tenantId?, metadata? }`, needs the `users.invite` permission) creates or links the user and emits `USER_INVITED` with a single-use `token`. Email a link containing the token; the invited person sets a password with `resetPassword({ token, newPassword })` and then signs in. From your own code, call `InviteService.inviteUser(...)` instead of the endpoint.

**Invite records (`invite.enabled`, 2.21.0).** Use these when invites must be listed, revoked, sent again, typed as a short key, or accepted without a password:

```ts
import type { IAuthModuleOptions } from '@ackplus/nest-auth';

export const inviteOptions: Partial<IAuthModuleOptions> = {
  invite: {
    enabled: true,               // needs the nest_auth_invites table
    expiresIn: '48h',
    maxAttempts: 5,              // wrong keys before the invite locks
    keyFormat: 'code',           // 'token' (link, default) or 'code' (typed, XXXX-XXXX)
    acceptWith: 'passwordless',  // 'password' (default) or 'passwordless'
    createUserOnAccept: true,    // no account until the invite is accepted
  },
};
```

- `USER_INVITED` then carries `key`, `invite` and `resent` (and an empty `token`). Send `key` by email or SMS; never log it or return it from an endpoint. Only its hash is stored.
- The member calls `checkInvite({ email, key })`, then `acceptInvite({ acceptanceToken, password? })`, which signs them in. Send `password` only when the check answered `requiresPassword: true`. An existing password is never overwritten.
- Errors: `INVITE_INVALID` (also any wrong key), `INVITE_EXPIRED`, `INVITE_USED`, `INVITE_REVOKED`, `INVITE_LOCKED` (403), `INVITE_ACCOUNT_UNVERIFIED` (the address already has an unverified account with a password: its owner resets the password and verifies first). An invite record takes an email or a phone, not both.
- Admin: `GET /auth/invites`, `POST /auth/invites/:id/resend`, `POST /auth/invites/:id/revoke` (permission `users.invite`). `roleIds` on `POST /auth/invite` also needs `users.invite.roles`.
- From your own code: `inviteService.createInvite({ email, tenantId, roleIds, invitedBy })`, `listInvites`, `resendInvite`, `revokeInvite`. `createInvite` does not check which roles the inviter may grant: do that yourself.

## Temporary passwords

When an admin sets a password for someone, flag the user `mustChangePassword`. The flag is on the login response and on `GET /auth/me`, so the UI can route to change-password. `mustChangePassword: { enforce: true }` additionally blocks every other route on the server until it is changed.

## Listeners this feature needs

`EMAIL_VERIFICATION_REQUESTED`, `PHONE_VERIFICATION_REQUESTED`, `PASSWORD_RESET_REQUESTED`, and `USER_INVITED` if invitations are used. See `advanced.md` → Events.
