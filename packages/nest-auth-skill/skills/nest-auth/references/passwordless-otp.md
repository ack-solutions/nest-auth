# Passwordless / OTP login

A one-time code is sent by email or SMS and the user signs in with it. Can be the only login method or sit next to passwords and social login.

## Backend

```ts
import type { IAuthModuleOptions } from '@ackplus/nest-auth';

export const passwordless: Partial<IAuthModuleOptions> = {
  passwordless: {
    enabled: true,
    allowSignUp: false, // true = an unknown email/phone creates an account
  },
  otp: { length: 6, format: 'numeric', codeExpiresIn: '10m', maxAttempts: 5 },
};
```

`otp` is optional and shared by every code the library issues (default: 6 digits, 30 minutes). `otp.generate` accepts your own generator.

## Deliver the code

The app sends the code with its own mail/SMS service.

```ts
import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { NestAuthEvents } from '@ackplus/nest-auth';
import type { PasswordlessCodeRequestedEvent } from '@ackplus/nest-auth';

@Injectable()
export class PasswordlessListener {
  @OnEvent(NestAuthEvents.PASSWORDLESS_CODE_REQUESTED)
  async send(event: PasswordlessCodeRequestedEvent) {
    const { user, channel, code } = event.payload;
    if (channel === 'email') {
      // await this.mailer.send(user.email, `Your code is ${code}`)
    } else {
      // await this.sms.send(user.phone, `Your code is ${code}`)
    }
  }
}
```

Register the class in a module's `providers`. Use the project's existing mail/SMS service. If it has none, ask the user which one they want; for local development a listener that logs the code is enough.

## Client

```ts
import { AuthClient } from '@ackplus/nest-auth-client';

export async function passwordlessLogin(auth: AuthClient, email: string, code: string) {
  await auth.passwordlessSend({ identifier: email, channel: 'email' }); // or channel: 'sms'
  // ...the user types the code...
  return auth.passwordlessLogin({ identifier: email, code, channel: 'email' });
}
```

`passwordlessLogin` returns the normal login response. In React both functions are on `useNestAuth()`.

## Variations

- **Magic link:** there is no separate link endpoint. Put the identifier and code in a URL in your email, and have the page it opens call `passwordlessLogin`.
- **SMS:** `channel: 'sms'` with a phone number as `identifier`.
- **Sign-up by code:** `allowSignUp: true`.

## Worth suggesting

The send endpoint emails or texts on behalf of anonymous callers. Rate limiting (`security.md`) is a sensible addition when it is public; offer it rather than adding it silently.

## Passkeys (WebAuthn)

Sign-in with a fingerprint, face or security key. Install `@simplewebauthn/server@13`, add the `nest_auth_passkeys` and `nest_auth_passkey_challenges` tables, then:

```ts
import type { IAuthModuleOptions } from '@ackplus/nest-auth';

export const passkeyOptions: Partial<IAuthModuleOptions> = {
  passkey: {
    enabled: true,
    rpId: 'example.com',                  // bare domain; never change it later
    origins: ['https://app.example.com'], // every origin the app is served from
    userVerification: 'required',         // default; a passkey sign-in then also satisfies MFA
  },
};
```

```ts
import { AuthClient } from '@ackplus/nest-auth-client';

export async function passkeyFlows(auth: AuthClient) {
  if (!auth.passkey.isSupported()) return;
  await auth.passkey.login();                       // no email: the passkey says who the user is
  await auth.passkey.register({ label: 'MacBook' }); // while signed in
  const mine = await auth.passkey.list();
  if (mine.length > 1) await auth.passkey.remove(mine[0].id);
}
```

- Production: `origins` must be `https` (plain `http` only for `localhost`) and on the `rpId` or a subdomain of it; the app refuses to start otherwise. `GET /auth/client-config` has `passkey.enabled` when passkeys are on: show the button only then.
- Never write your own WebAuthn routes or challenge store: the package checks the challenge (single use, 5 minutes, bound to its ceremony and user), the origin, the relying party, the signature and the signature counter.
- Refusals answer `PASSKEY_VERIFICATION_FAILED`; a stale challenge `PASSKEY_CHALLENGE_INVALID`; removing the only sign-in method `PASSKEY_LAST_SIGN_IN_METHOD`.
- A panel with no passwords: `registration: { enabled: false }`, `invite: { enabled: true, acceptWith: 'passkey', createUserOnAccept: true }`, and the member finishes with `auth.passkey.register({ acceptanceToken })` after `checkInvite`.
- Lost every passkey in a passkey-only app: on the server, delete the user's `NestAuthPasskey` rows, call `sessionManager.revokeAllUserSessions(userId)`, then `inviteService.createInvite({ email })` without `roleIds`. The invite binds to the existing account (no duplicate, roles kept) and the user registers a new passkey with it. Never add a public recovery route.
- React Native / no `navigator.credentials`: pass `get` / `create` functions that take the options JSON and return the response JSON.
- Events: `PASSKEY_REGISTERED`, `PASSKEY_REMOVED`. Sign-ins use `LOGGED_IN` / `LOGIN_FAILED` with provider `passkey`.

## Limits

A code expires after `otp.codeExpiresIn` (10 minutes) and stops working after `otp.maxAttempts` wrong tries (5); ask for a new one then. It only works with the channel and the email or phone it was sent to. A person who has their own MFA switched on is asked for that step after the code (`isRequiresMfa: true`).
