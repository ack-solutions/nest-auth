import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'exceptions.dart';
import 'models.dart';
import 'token_storage.dart';

/// HTTP client for a `@ackplus/nest-auth` backend, in header-token mode.
///
/// Tokens are persisted through the supplied [TokenStorage] and sent in the
/// `Authorization` header. A 401 on an authenticated request triggers a single
/// transparent refresh-and-retry.
///
/// ```dart
/// final client = NestAuthClient(
///   baseUrl: 'https://api.example.com',
///   storage: SecureTokenStorage(),
/// );
/// await client.loginWithEmail('a@b.com', 'secret');
/// final user = await client.getSessionUserData();
/// ```
class NestAuthClient {
  final String baseUrl;
  final TokenStorage storage;
  final http.Client _http;

  static const _accessKey = 'accessToken';
  static const _refreshKey = 'refreshToken';
  static const _trustKey = 'trustToken';

  /// Header the trusted-device token is sent in (the backend's
  /// `mfa.trustDeviceStorageName`, default `nest_auth_device_trust`).
  final String trustDeviceHeaderName;

  /// How long one request may take before it fails with a
  /// [TimeoutException] (default 30 seconds, like the JS client).
  final Duration requestTimeout;

  /// The refresh in flight, shared by every caller until it completes.
  Future<TokenPair?>? _refreshing;

  // Endpoint paths (relative to baseUrl; match the backend's auth controller).
  static const _loginPath = '/auth/login';
  static const _selectLoginTenantPath = '/auth/login/select-tenant';
  static const _signupPath = '/auth/signup';
  static const _inviteCheckPath = '/auth/invite/check';
  static const _passkeyRegisterOptionsPath = '/auth/passkey/register/options';
  static const _passkeyRegisterVerifyPath = '/auth/passkey/register/verify';
  static const _passkeyLoginOptionsPath = '/auth/passkey/login/options';
  static const _passkeyLoginVerifyPath = '/auth/passkey/login/verify';
  static const _passkeysPath = '/auth/passkeys';
  static const _sessionsPath = '/auth/sessions';
  static const _inviteAcceptPath = '/auth/invite/accept';
  static const _logoutPath = '/auth/logout';
  static const _refreshPath = '/auth/refresh-token';
  static const _mePath = '/auth/me';
  static const _passwordlessSendPath = '/auth/passwordless/send';
  static const _forgotPasswordPath = '/auth/forgot-password';
  static const _verifyForgotPasswordOtpPath = '/auth/verify-forgot-password-otp';
  static const _resetPasswordPath = '/auth/reset-password';
  static const _changePasswordPath = '/auth/change-password';
  static const _sendEmailVerificationPath = '/auth/send-email-verification';
  static const _verifyEmailPath = '/auth/verify-email';
  static const _sendPhoneVerificationPath = '/auth/send-phone-verification';
  static const _verifyPhonePath = '/auth/verify-phone';
  static const _switchTenantPath = '/auth/switch-tenant';
  static const _mfaChallengePath = '/auth/mfa/challenge';
  static const _mfaVerifyPath = '/auth/mfa/verify';
  static const _mfaVerifyRecoveryCodePath = '/auth/mfa/verify-recovery-code';
  static const _mfaStatusPath = '/auth/mfa/status';

  NestAuthClient({
    required String baseUrl,
    TokenStorage? storage,
    http.Client? httpClient,
    this.trustDeviceHeaderName = 'nest_auth_device_trust',
    this.requestTimeout = const Duration(seconds: 30),
  })  : baseUrl = baseUrl.endsWith('/')
            ? baseUrl.substring(0, baseUrl.length - 1)
            : baseUrl,
        storage = storage ?? InMemoryTokenStorage(),
        _http = httpClient ?? http.Client();

  /// The current access token, or null when signed out.
  Future<String?> get accessToken => storage.read(_accessKey);

  /// Whether an access token is currently stored.
  Future<bool> get isAuthenticated async =>
      (await storage.read(_accessKey)) != null;

  /// The stored trusted-device token, or null. Kept across logout: it marks
  /// this device, not the session.
  Future<String?> get trustToken => storage.read(_trustKey);

  /// Forget this device's trust, so the next sign-in asks for the second step.
  Future<void> clearTrustToken() => storage.delete(_trustKey);

  /// Register a new account. Returns tokens and persists them.
  Future<AuthResponse> signup({
    String? email,
    String? phone,
    required String password,
    String? tenantId,
    Map<String, dynamic>? extra,
  }) async {
    final body = <String, dynamic>{
      if (email != null) 'email': email,
      if (phone != null) 'phone': phone,
      'password': password,
      if (tenantId != null) 'tenantId': tenantId,
      ...?extra,
    };
    final json = await _send('POST', _signupPath, body: body, auth: false);
    final auth = AuthResponse.fromJson(json);
    await _storeTokens(auth.accessToken, auth.refreshToken);
    return auth;
  }

  /// Log in with a provider (default `email`). For email/password pass
  /// `credentials: {'email': ..., 'password': ...}`.
  Future<AuthResponse> login({
    String providerName = 'email',
    required Map<String, dynamic> credentials,
    bool createUserIfNotExists = false,
    String? tenantId,
  }) async {
    final body = <String, dynamic>{
      'providerName': providerName,
      'credentials': credentials,
      'createUserIfNotExists': createUserIfNotExists,
      if (tenantId != null) 'tenantId': tenantId,
    };
    final json = await _send('POST', _loginPath, body: body, auth: false);
    final auth = AuthResponse.fromJson(json);
    if (auth.accessToken.isNotEmpty) {
      await _storeTokens(auth.accessToken, auth.refreshToken);
    }
    return auth;
  }

  /// Convenience email/password login.
  Future<AuthResponse> loginWithEmail(String email, String password,
          {String? tenantId}) =>
      login(
        credentials: {'email': email, 'password': password},
        tenantId: tenantId,
      );

  /// Finish a login that returned `requiresTenantSelection` (backend
  /// `tenant.discoverOnLogin`, ISOLATED mode): pass its `selectionToken` and
  /// the tenant the member picked from `tenants`. Persists tokens like
  /// [login]; check `isRequiresMfa` the same way. The token is single use.
  Future<AuthResponse> selectLoginTenant({
    required String selectionToken,
    required String tenantId,
  }) async {
    final json = await _send('POST', _selectLoginTenantPath,
        body: {'selectionToken': selectionToken, 'tenantId': tenantId},
        auth: false);
    final auth = AuthResponse.fromJson(json);
    if (auth.accessToken.isNotEmpty) {
      await _storeTokens(auth.accessToken, auth.refreshToken);
    }
    return auth;
  }

  /// Prove an invite key (backend `invite.enabled`) for the [email] or [phone]
  /// it was sent to. Returns an [InviteCheck] with the `acceptanceToken` for
  /// [acceptInvite]. A wrong key throws `INVITE_INVALID`; an invite that can no
  /// longer be accepted throws `INVITE_EXPIRED`, `INVITE_USED`,
  /// `INVITE_REVOKED` or `INVITE_LOCKED`.
  Future<InviteCheck> checkInvite({
    String? email,
    String? phone,
    required String key,
    String? tenantId,
  }) async {
    final json = await _send('POST', _inviteCheckPath,
        body: {
          if (email != null) 'email': email,
          if (phone != null) 'phone': phone,
          'key': key,
          if (tenantId != null) 'tenantId': tenantId,
        },
        auth: false);
    return InviteCheck.fromJson(json);
  }

  /// Accept an invite with the token from [checkInvite]; pass [password] when
  /// `requiresPassword` was true. Persists tokens like [login].
  Future<AuthResponse> acceptInvite({
    required String acceptanceToken,
    String? password,
  }) async {
    final json = await _send('POST', _inviteAcceptPath,
        body: {
          'acceptanceToken': acceptanceToken,
          if (password != null) 'password': password,
        },
        auth: false);
    final auth = AuthResponse.fromJson(json);
    if (auth.accessToken.isNotEmpty) {
      await _storeTokens(auth.accessToken, auth.refreshToken);
    }
    return auth;
  }

  // --- The person's own sessions ("your devices") ----------------------------

  /// The signed-in person's live sessions, with `current` marking this device.
  Future<List<SessionInfo>> listSessions() async {
    final json = await _send('GET', _sessionsPath, auth: true);
    final rows = json['data'] as List<dynamic>? ?? const [];
    return rows
        .map((e) => SessionInfo.fromJson((e as Map).cast<String, dynamic>()))
        .toList();
  }

  /// End one of the person's own sessions (for example a lost phone).
  /// `SESSION_NOT_FOUND` when it is not theirs or not there.
  Future<Map<String, dynamic>> revokeSession(String sessionId) =>
      _send('DELETE', '$_sessionsPath/${Uri.encodeComponent(sessionId)}', auth: true);

  /// End every session of the person except this one.
  Future<Map<String, dynamic>> revokeOtherSessions() =>
      _send('POST', '$_sessionsPath/revoke-others', body: {}, auth: true);

  // --- Passkeys (backend `passkey.enabled`) ----------------------------------
  //
  // The SDK does the server half of each ceremony. Your app runs the platform
  // prompt in between, with a passkey plugin (e.g. `passkeys`,
  // `credential_manager`) that takes and returns the WebAuthn JSON.

  /// Start a passkey sign-in: `options` for the platform prompt, and the
  /// `challengeId` to send back with its result. Takes no identifier.
  Future<PasskeyOptions> passkeyLoginOptions() async => PasskeyOptions.fromJson(
      await _send('POST', _passkeyLoginOptionsPath, body: {}, auth: false));

  /// Finish a passkey sign-in with the platform's response JSON. Persists
  /// tokens like [login]. `PASSKEY_VERIFICATION_FAILED` when it is refused.
  Future<AuthResponse> passkeyLoginVerify({
    required String challengeId,
    required Map<String, dynamic> response,
    String? tenantId,
  }) async {
    final json = await _send('POST', _passkeyLoginVerifyPath,
        body: {
          'challengeId': challengeId,
          'response': response,
          if (tenantId != null) 'tenantId': tenantId,
        },
        auth: false);
    final auth = AuthResponse.fromJson(json);
    if (auth.accessToken.isNotEmpty) {
      await _storeTokens(auth.accessToken, auth.refreshToken);
    }
    return auth;
  }

  /// Start registering a passkey: for the signed-in user, or — with
  /// [acceptanceToken] from [checkInvite] — for the member accepting an invite.
  Future<PasskeyOptions> passkeyRegisterOptions({String? acceptanceToken}) async =>
      PasskeyOptions.fromJson(await _send('POST', _passkeyRegisterOptionsPath,
          body: {if (acceptanceToken != null) 'acceptanceToken': acceptanceToken},
          auth: acceptanceToken == null));

  /// Finish registering. Signed in: returns the new passkey as JSON. With
  /// [acceptanceToken]: accepts the invite, persists the tokens it returns and
  /// returns that login response as JSON (`AuthResponse.fromJson`).
  Future<Map<String, dynamic>> passkeyRegisterVerify({
    required String challengeId,
    required Map<String, dynamic> response,
    String? label,
    String? acceptanceToken,
  }) async {
    final json = await _send('POST', _passkeyRegisterVerifyPath,
        body: {
          'challengeId': challengeId,
          'response': response,
          if (label != null) 'label': label,
          if (acceptanceToken != null) 'acceptanceToken': acceptanceToken,
        },
        auth: acceptanceToken == null);
    if (acceptanceToken != null) {
      final auth = AuthResponse.fromJson(json);
      if (auth.accessToken.isNotEmpty) {
        await _storeTokens(auth.accessToken, auth.refreshToken);
      }
    }
    return json;
  }

  /// The signed-in user's passkeys.
  Future<List<Passkey>> listPasskeys() async {
    final json = await _send('GET', _passkeysPath, auth: true);
    final rows = json['data'] as List<dynamic>? ?? const [];
    return rows
        .map((e) => Passkey.fromJson((e as Map).cast<String, dynamic>()))
        .toList();
  }

  /// Remove a passkey. `PASSKEY_LAST_SIGN_IN_METHOD` when it is the only way
  /// to sign in to the account.
  Future<Map<String, dynamic>> removePasskey(String passkeyId) =>
      _send('DELETE', '$_passkeysPath/${Uri.encodeComponent(passkeyId)}', auth: true);

  /// Social login — acquire the provider token natively first.
  ///
  /// - `type`: for Google, `'idToken'` (default) or `'accessToken'`.
  /// - `nonce`: native replay-protection nonce; must match the token's nonce.
  /// - `name`: Apple only returns the name on the first sign-in — pass it here.
  /// - `firstName` / `lastName`: given/family name captured by the app (Apple
  ///   returns these only on the first authorization). Preferred over `name`.
  /// - `avatarUrl`: profile-picture URL your app sourced (Apple provides none;
  ///   Google's own picture is used as a fallback when omitted).
  /// - `tenantId`: the tenant to sign in to. Omit it with the backend's
  ///   `tenant.discoverOnLogin` to find the tenant by this provider account.
  Future<AuthResponse> socialLogin(
    String providerName,
    String token, {
    String? type,
    String? nonce,
    String? name,
    String? firstName,
    String? lastName,
    String? avatarUrl,
    String? tenantId,
  }) =>
      login(
        providerName: providerName,
        credentials: {
          'token': token,
          if (type != null) 'type': type,
          if (nonce != null) 'nonce': nonce,
          if (name != null) 'name': name,
          if (firstName != null) 'firstName': firstName,
          if (lastName != null) 'lastName': lastName,
          if (avatarUrl != null) 'avatarUrl': avatarUrl,
        },
        createUserIfNotExists: true,
        tenantId: tenantId,
      );

  /// Fetch the current session user (`GET /auth/me`).
  Future<SessionUser> getSessionUserData() async {
    final json = await _send('GET', _mePath, auth: true);
    return SessionUser.fromJson(json);
  }

  /// Exchange the stored refresh token for a fresh pair. Returns null when
  /// there is nothing to refresh.
  ///
  /// Calls made while a refresh is in flight share it: the backend rotates
  /// refresh tokens and treats a second use of the same one as reuse, which
  /// ends the session.
  Future<TokenPair?> refresh() =>
      _refreshing ??= _refresh().whenComplete(() => _refreshing = null);

  Future<TokenPair?> _refresh() async {
    final rt = await storage.read(_refreshKey);
    if (rt == null) return null;
    final json =
        await _send('POST', _refreshPath, body: {'refreshToken': rt}, auth: false);
    final access = json['accessToken'] as String? ?? '';
    if (access.isEmpty) return null;
    final pair = TokenPair(
      accessToken: access,
      refreshToken: json['refreshToken'] as String? ?? rt,
    );
    await _storeTokens(pair.accessToken, pair.refreshToken);
    return pair;
  }

  /// Log out — revokes the session server-side (best effort) and clears local
  /// tokens regardless.
  Future<void> logout() async {
    try {
      // The refresh token goes too: with an expired access token the server
      // finds no user, and the refresh token still names the session to end.
      final refreshToken = await storage.read(_refreshKey);
      await _send('POST', _logoutPath,
          body: {if (refreshToken != null) 'refreshToken': refreshToken},
          auth: true);
    } catch (_) {
      // Ignore — we still clear local state below.
    }
    await storage.delete(_accessKey);
    await storage.delete(_refreshKey);
  }

  // --- Passwordless ----------------------------------------------------------

  /// Send a passwordless login code. `channel` is `'email'` or `'sms'`,
  /// `identifier` is the matching email / phone.
  Future<Map<String, dynamic>> passwordlessSend({
    required String identifier,
    required String channel,
    String? tenantId,
  }) =>
      _send('POST', _passwordlessSendPath, auth: false, body: {
        'identifier': identifier,
        'channel': channel,
        if (tenantId != null) 'tenantId': tenantId,
      });

  /// Complete a passwordless login with the received `code`. Persists tokens.
  Future<AuthResponse> passwordlessLogin({
    required String identifier,
    required String code,
    String channel = 'email',
    String? tenantId,
  }) =>
      login(
        providerName: 'passwordless',
        credentials: {
          'identifier': identifier,
          'code': code,
          'channels': [channel],
        },
        tenantId: tenantId,
      );

  // --- Password management ----------------------------------------------------

  /// Request a password-reset code (sent by email or SMS).
  ///
  /// In ISOLATED mode pass [tenantId], or leave it out when the backend sets
  /// `tenant.discoverOnLogin.passwordReset`: one code then covers every account
  /// of the email, and [verifyForgotPasswordOtp] may answer
  /// `requiresTenantSelection` with a `resetToken` per tenant.
  Future<Map<String, dynamic>> forgotPassword({
    String? email,
    String? phone,
    String? tenantId,
  }) =>
      _send('POST', _forgotPasswordPath, auth: false, body: {
        if (email != null) 'email': email,
        if (phone != null) 'phone': phone,
        if (tenantId != null) 'tenantId': tenantId,
      });

  /// [verifyForgotPasswordOtp]'s `tenants` when the code was proven for
  /// accounts in several tenants (each with its own `resetToken`).
  static List<LoginTenantOption> resetTenantsOf(Map<String, dynamic> response) =>
      (response['tenants'] as List<dynamic>? ?? const [])
          .whereType<Map<String, dynamic>>()
          .map(LoginTenantOption.fromJson)
          .toList();

  /// Verify the reset code; returns a `resetToken`/`token` to pass to
  /// [resetPassword].
  Future<Map<String, dynamic>> verifyForgotPasswordOtp({
    String? email,
    String? phone,
    required String code,
    String? tenantId,
  }) =>
      _send('POST', _verifyForgotPasswordOtpPath, auth: false, body: {
        if (email != null) 'email': email,
        if (phone != null) 'phone': phone,
        'code': code,
        if (tenantId != null) 'tenantId': tenantId,
      });

  /// Set a new password using the token from [verifyForgotPasswordOtp].
  Future<Map<String, dynamic>> resetPassword({
    required String token,
    required String newPassword,
  }) =>
      _send('POST', _resetPasswordPath, auth: false, body: {
        'token': token,
        'newPassword': newPassword,
      });

  /// Change the password for the signed-in user.
  Future<Map<String, dynamic>> changePassword({
    required String currentPassword,
    required String newPassword,
  }) =>
      _send('POST', _changePasswordPath, auth: true, body: {
        'currentPassword': currentPassword,
        'newPassword': newPassword,
      });

  // --- Email / phone verification --------------------------------------------

  /// Send an email-verification code. Signed in, or with no session by
  /// passing [verificationToken] (from signup's `verification`, or your
  /// server's `VerificationService.issueVerificationToken`).
  Future<Map<String, dynamic>> sendEmailVerification({
    String? tenantId,
    String? verificationToken,
  }) =>
      _send('POST', _sendEmailVerificationPath, auth: true, body: {
        if (tenantId != null) 'tenantId': tenantId,
        if (verificationToken != null) 'verificationToken': verificationToken,
      });

  /// Verify the email with the received `code` (see [sendEmailVerification]
  /// for [verificationToken]).
  Future<Map<String, dynamic>> verifyEmail({
    required String code,
    String? tenantId,
    String? verificationToken,
  }) =>
      _send('POST', _verifyEmailPath, auth: true, body: {
        'code': code,
        if (tenantId != null) 'tenantId': tenantId,
        if (verificationToken != null) 'verificationToken': verificationToken,
      });

  /// Send a phone-verification SMS (see [sendEmailVerification] for
  /// [verificationToken]).
  Future<Map<String, dynamic>> sendPhoneVerification({
    String? tenantId,
    String? verificationToken,
  }) =>
      _send('POST', _sendPhoneVerificationPath, auth: true, body: {
        if (tenantId != null) 'tenantId': tenantId,
        if (verificationToken != null) 'verificationToken': verificationToken,
      });

  /// Verify the phone with the received `code`.
  Future<Map<String, dynamic>> verifyPhone({
    required String code,
    String? tenantId,
    String? verificationToken,
  }) =>
      _send('POST', _verifyPhonePath, auth: true, body: {
        'code': code,
        if (tenantId != null) 'tenantId': tenantId,
        if (verificationToken != null) 'verificationToken': verificationToken,
      });

  // --- Multi-tenancy ----------------------------------------------------------

  /// Switch the active tenant; returns fresh tokens for the new tenant and
  /// persists them.
  Future<AuthResponse> switchTenant(String tenantId) async {
    final json = await _send('POST', _switchTenantPath,
        auth: true, body: {'tenantId': tenantId});
    final auth = AuthResponse.fromJson(json);
    if (auth.accessToken.isNotEmpty) {
      await _storeTokens(auth.accessToken, auth.refreshToken);
    }
    return auth;
  }

  // --- MFA --------------------------------------------------------------------

  /// During an MFA-gated login, request an email/SMS one-time code.
  /// `method` is `'email'` or `'phone'`.
  Future<Map<String, dynamic>> sendMfaChallenge({String method = 'email'}) =>
      _send('POST', _mfaChallengePath, auth: true, body: {'method': method});

  /// Complete an MFA-gated login with the one-time `otp`. Persists tokens.
  Future<AuthResponse> verifyMfa({
    required String otp,
    String? method,
    bool trustDevice = false,
  }) async {
    final json = await _send('POST', _mfaVerifyPath, auth: true, body: {
      'otp': otp,
      if (method != null) 'method': method,
      'trustDevice': trustDevice,
    });
    final auth = AuthResponse.fromJson(json);
    if (auth.accessToken.isNotEmpty) {
      await _storeTokens(auth.accessToken, auth.refreshToken);
    }
    await _storeTrust(auth);
    return auth;
  }

  /// Complete an MFA-gated login by redeeming a single-use recovery (backup)
  /// `code`. Unlike a reset, MFA stays enabled and your factors are kept — the
  /// code acts as a backup authenticator. Persists tokens.
  Future<AuthResponse> verifyRecoveryCode({
    required String code,
    bool trustDevice = false,
  }) async {
    final json = await _send('POST', _mfaVerifyRecoveryCodePath, auth: true, body: {
      'code': code,
      'trustDevice': trustDevice,
    });
    final auth = AuthResponse.fromJson(json);
    if (auth.accessToken.isNotEmpty) {
      await _storeTokens(auth.accessToken, auth.refreshToken);
    }
    await _storeTrust(auth);
    return auth;
  }

  /// Fetch the current user's MFA status.
  Future<Map<String, dynamic>> getMfaStatus() =>
      _send('GET', _mfaStatusPath, auth: true);

  /// Release the underlying HTTP client.
  void close() => _http.close();

  // --------------------------------------------------------------------------

  Future<void> _storeTokens(String access, String refresh) async {
    if (access.isNotEmpty) await storage.write(_accessKey, access);
    if (refresh.isNotEmpty) await storage.write(_refreshKey, refresh);
  }

  Future<void> _storeTrust(AuthResponse auth) async {
    final token = auth.trustToken;
    if (token != null && token.isNotEmpty) await storage.write(_trustKey, token);
  }

  Future<Map<String, dynamic>> _send(
    String method,
    String path, {
    Map<String, dynamic>? body,
    required bool auth,
    bool isRetry = false,
  }) async {
    final uri = Uri.parse('$baseUrl$path');
    final headers = <String, String>{'Content-Type': 'application/json'};
    // The trusted-device token goes on every request, like the JS client: the
    // backend checks it on sign-in (including a login without a tenant and
    // `login/select-tenant`) against the account being signed in.
    final trust = await storage.read(_trustKey);
    if (trust != null && trust.isNotEmpty) headers[trustDeviceHeaderName] = trust;
    if (auth) {
      final token = await storage.read(_accessKey);
      if (token != null) headers['Authorization'] = 'Bearer $token';
    }

    final Future<http.Response> pending;
    if (method == 'GET') {
      pending = _http.get(uri, headers: headers);
    } else if (method == 'DELETE') {
      pending = _http.delete(uri, headers: headers);
    } else {
      pending = _http.post(
        uri,
        headers: headers,
        body: body == null ? null : jsonEncode(body),
      );
    }
    final res = await pending.timeout(requestTimeout);

    // Transparent refresh-and-retry once on 401.
    if (res.statusCode == 401 && auth && !isRetry) {
      final pair = await refresh();
      if (pair != null) {
        return _send(method, path, body: body, auth: auth, isRetry: true);
      }
    }

    final dynamic decoded =
        res.body.isEmpty ? <String, dynamic>{} : jsonDecode(res.body);

    if (res.statusCode >= 200 && res.statusCode < 300) {
      return decoded is Map<String, dynamic>
          ? decoded
          : <String, dynamic>{'data': decoded};
    }

    final map = decoded is Map<String, dynamic> ? decoded : <String, dynamic>{};
    throw NestAuthException(
      statusCode: res.statusCode,
      message: (map['message'] ?? 'Request failed').toString(),
      code: map['code']?.toString(),
      body: map,
    );
  }
}
