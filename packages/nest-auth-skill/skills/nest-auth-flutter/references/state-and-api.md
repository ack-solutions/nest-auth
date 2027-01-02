# State, roles, your own API, tenants, errors (Flutter)

## State management

`NestAuthController` is a plain `ChangeNotifier`, so it plugs into anything.

```dart
import 'package:flutter/material.dart';
import 'package:nest_auth_flutter/nest_auth_flutter.dart';

// Plain Flutter: rebuild part of the tree when auth changes.
Widget accountLabel(NestAuthController auth) => ListenableBuilder(
      listenable: auth,
      builder: (context, _) => Text(auth.user?.email ?? 'Signed out'),
    );
```

- **provider:** `ChangeNotifierProvider.value(value: auth)` and `context.watch<NestAuthController>()`.
- **Riverpod:** `ChangeNotifierProvider((ref) => auth)`, or a `Notifier` that calls the client.
- **Bloc / GetX / MobX:** keep the project's pattern and call `NestAuthClient` from it. The controller is optional.

## Roles and permissions in the UI

The session user's extra fields are in `user.raw`.

```dart
import 'package:nest_auth_flutter/nest_auth_flutter.dart';

bool hasPermission(SessionUser? user, String permission) {
  final list = (user?.raw['permissions'] as List?) ?? const [];
  return list.contains(permission);
}

bool hasRole(SessionUser? user, String role) {
  final roles = (user?.raw['roles'] as List?) ?? const [];
  return roles.any((r) => r is Map && r['name'] == role);
}
```

These hide or show widgets; the backend enforces access. Call `auth.refreshUser()` to pick up role changes.

## Calling the app's own API

`NestAuthClient` signs its own auth calls. For the app's other endpoints, add the token with whatever HTTP client the project uses.

```dart
import 'package:http/http.dart' as http;
import 'package:nest_auth_flutter/nest_auth_flutter.dart';

Future<http.Response> authedGet(NestAuthClient client, Uri url) async {
  Future<http.Response> send() async {
    final token = await client.accessToken;
    return http.get(url, headers: {if (token != null) 'Authorization': 'Bearer $token'});
  }

  var res = await send();
  if (res.statusCode == 401 && await client.refresh() != null) {
    res = await send(); // retry once with the new token
  }
  return res;
}
```

With Dio, do the same in an interceptor: set the header in `onRequest`, and in `onError` for a 401 call `client.refresh()` and retry once.

## Tenants

```dart
import 'package:nest_auth_flutter/nest_auth_flutter.dart';

// SHARED backend: switch the active tenant without signing in again.
Future<void> switchTenant(NestAuthController auth, String tenantId) async {
  await auth.client.switchTenant(tenantId);
  await auth.refreshUser(); // roles for the new tenant
}

// ISOLATED backend: the tenant is chosen before login.
Future<void> tenantLogin(NestAuthController auth, String tenantId, String email, String password) async {
  final res = await auth.client.login(
    credentials: {'email': email, 'password': password},
    tenantId: tenantId,
  );
  if (!res.isRequiresMfa) await auth.refreshUser();
}
```

Resolve a tenant from a slug with the public endpoint `GET /auth/tenants/lookup?slug=...` (see `rest-api.md`).

ISOLATED backend with `tenant.discoverOnLogin`: skip the tenant step. Log in without `tenantId`; when several tenants match, the response lists them and the member picks one. `LoginTenantOption.metadata` holds the backend's `describeTenants` fields (logo, town). From 2.20.0, `verifyMfa(trustDevice: true)` stores the trust token and the client sends it as the `nest_auth_device_trust` header, so a trusted device skips MFA (also on these logins); `clearTrustToken()` forgets it. `forgotPassword` takes `tenantId`; with the backend's `passwordReset`, leave it out and read `NestAuthClient.resetTenantsOf(res)` (each has `resetToken`) from `verifyForgotPasswordOtp`:

```dart
import 'package:nest_auth_flutter/nest_auth_flutter.dart';

Future<void> discoveringLogin(
  NestAuthController auth,
  String email,
  String password,
  Future<String> Function(List<LoginTenantOption> tenants) pickTenant,
) async {
  var res = await auth.loginWithEmail(email, password);
  if (res.requiresTenantSelection) {
    final tenantId = await pickTenant(res.tenants);
    res = await auth.selectLoginTenant(
      selectionToken: res.selectionToken!,
      tenantId: tenantId,
    );
  }
  if (res.isRequiresMfa) {
    // show the MFA step (see mfa.md)
  }
}
```

The selection token is single use and short-lived; on `TENANT_SELECTION_INVALID` return to the sign-in form. `socialLogin`, `signInWithGoogleIdToken` and `signInWithAppleCredential` take an optional `tenantId` and work the same way without it.

## Errors

Failed calls throw `NestAuthException` with `statusCode`, `message`, `code` and `body`. Branch on `code`, show `message`. The controller also keeps the last failure in `auth.lastError` and rethrows.

A failed request is not always a logout: only treat the user as signed out when `refresh()` returns null or the status is 401 after a retry. Network errors should leave the session alone.

## Lifecycle

`auth.restore()` on app start; `auth.logout()` clears tokens even if the server call fails; `authClient.close()` releases the HTTP client when the app shuts down (rarely needed).

## Starting offline

If the server cannot be reached at start (no network, a timeout, a 5xx), `restore()` keeps the stored tokens, leaves `status` at `unknown` and puts the failure in `lastError`: show a retry and call `restore()` again. Only a 401 or 403 ends in `unauthenticated`. A request fails with `TimeoutException` after `requestTimeout` (30 seconds by default, `NestAuthClient(requestTimeout: …)`).
