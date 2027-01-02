/// A pair of access + refresh tokens returned by the backend.
class TokenPair {
  final String accessToken;
  final String refreshToken;

  const TokenPair({required this.accessToken, required this.refreshToken});
}

/// Where the user stands against the backend's contact-verification policy
/// (`registration.verification`). Returned by login, signup, `selectLoginTenant`
/// and `GET /auth/me`, and in the body of a `403 EMAIL_NOT_VERIFIED` /
/// `VERIFICATION_REQUIRED`.
class VerificationState {
  /// The user must verify before using the app: show the verification screen.
  final bool required;

  /// `none`, `email`, `phone`, `any` or `all`.
  final String policy;

  /// Contacts (`email` / `phone`) the user has but hasn't verified.
  final List<String> pending;

  /// Contacts the policy needs that the user doesn't have: ask for them.
  final List<String> missing;

  /// Signup with `sendOnSignup`: contacts a code was just sent to.
  final List<String> sent;

  /// Signup without a session: pass it to the verification calls.
  final String? verificationToken;

  const VerificationState({
    required this.required,
    required this.policy,
    this.pending = const [],
    this.missing = const [],
    this.sent = const [],
    this.verificationToken,
  });

  static List<String> _list(dynamic v) =>
      (v as List<dynamic>? ?? const []).map((e) => e.toString()).toList();

  /// Null when [json] has no verification state.
  static VerificationState? fromJson(dynamic json) {
    if (json is! Map<String, dynamic>) return null;
    return VerificationState(
      required: json['required'] == true,
      policy: json['policy']?.toString() ?? 'none',
      pending: _list(json['pending']),
      missing: _list(json['missing']),
      sent: _list(json['sent']),
      verificationToken: json['verificationToken'] as String?,
    );
  }
}

/// One of the person's own sessions (`NestAuthClient.listSessions`).
class SessionInfo {
  final String id;

  /// The session of this device.
  final bool current;

  /// A short label, e.g. "Chrome - Mac".
  final String? deviceName;
  final String? userAgent;
  final String? ipAddress;
  final String? tenantId;
  final DateTime? createdAt;
  final DateTime? lastActive;

  const SessionInfo({
    required this.id,
    this.current = false,
    this.deviceName,
    this.userAgent,
    this.ipAddress,
    this.tenantId,
    this.createdAt,
    this.lastActive,
  });

  factory SessionInfo.fromJson(Map<String, dynamic> json) => SessionInfo(
        id: json['id']?.toString() ?? '',
        current: json['current'] == true,
        deviceName: json['deviceName'] as String?,
        userAgent: json['userAgent'] as String?,
        ipAddress: json['ipAddress'] as String?,
        tenantId: json['tenantId'] as String?,
        createdAt: DateTime.tryParse(json['createdAt']?.toString() ?? ''),
        lastActive: DateTime.tryParse(json['lastActive']?.toString() ?? ''),
      );
}

/// WebAuthn options from the server, for the platform passkey prompt.
class PasskeyOptions {
  /// Send back with the prompt's result.
  final String challengeId;

  /// WebAuthn creation / request options JSON.
  final Map<String, dynamic> options;

  const PasskeyOptions({required this.challengeId, required this.options});

  factory PasskeyOptions.fromJson(Map<String, dynamic> json) => PasskeyOptions(
        challengeId: json['challengeId']?.toString() ?? '',
        options: (json['options'] as Map?)?.cast<String, dynamic>() ?? const {},
      );
}

/// A registered passkey.
class Passkey {
  final String id;
  final String? label;
  final String? deviceType;
  final bool backedUp;
  final DateTime? createdAt;
  final DateTime? lastUsedAt;

  const Passkey({
    required this.id,
    this.label,
    this.deviceType,
    this.backedUp = false,
    this.createdAt,
    this.lastUsedAt,
  });

  factory Passkey.fromJson(Map<String, dynamic> json) => Passkey(
        id: json['id']?.toString() ?? '',
        label: json['label'] as String?,
        deviceType: json['deviceType'] as String?,
        backedUp: json['backedUp'] == true,
        createdAt: DateTime.tryParse(json['createdAt']?.toString() ?? ''),
        lastUsedAt: DateTime.tryParse(json['lastUsedAt']?.toString() ?? ''),
      );
}

/// The answer to `NestAuthClient.checkInvite`: the invite is valid, and this
/// is what accepting it needs.
class InviteCheck {
  /// Pass to `acceptInvite`. Short-lived.
  final String acceptanceToken;

  /// `password` or `passwordless`.
  final String acceptWith;

  /// Accepting must include a password.
  final bool requiresPassword;
  final String? email;
  final String? phone;
  final String? tenantId;
  final String? invitedBy;

  /// Role names the member gets on acceptance.
  final List<String> roles;
  final DateTime? expiresAt;
  final Map<String, dynamic> metadata;

  const InviteCheck({
    required this.acceptanceToken,
    required this.acceptWith,
    required this.requiresPassword,
    this.email,
    this.phone,
    this.tenantId,
    this.invitedBy,
    this.roles = const [],
    this.expiresAt,
    this.metadata = const {},
  });

  factory InviteCheck.fromJson(Map<String, dynamic> json) => InviteCheck(
        acceptanceToken: json['acceptanceToken']?.toString() ?? '',
        acceptWith: json['acceptWith']?.toString() ?? 'password',
        requiresPassword: json['requiresPassword'] == true,
        email: json['email'] as String?,
        phone: json['phone'] as String?,
        tenantId: json['tenantId'] as String?,
        invitedBy: json['invitedBy'] as String?,
        roles: (json['roles'] as List<dynamic>? ?? const [])
            .map((r) => (r is Map ? r['name'] : r).toString())
            .toList(),
        expiresAt: DateTime.tryParse(json['expiresAt']?.toString() ?? ''),
        metadata: (json['metadata'] as Map?)?.cast<String, dynamic>() ?? const {},
      );
}

/// The serialized session user (`GET /auth/me`). The full payload is kept on
/// [raw] so app-specific fields added via `getSessionUserData` hooks are
/// available without a typed model.
class SessionUser {
  final String id;
  final String? email;
  final String? phone;

  /// Contact-verification state; null when the backend has no policy.
  final VerificationState? verification;
  final Map<String, dynamic> raw;

  const SessionUser({
    required this.id,
    this.email,
    this.phone,
    this.verification,
    required this.raw,
  });

  factory SessionUser.fromJson(Map<String, dynamic> json) => SessionUser(
        id: json['id']?.toString() ?? '',
        email: json['email'] as String?,
        phone: json['phone'] as String?,
        verification: VerificationState.fromJson(json['verification']),
        raw: json,
      );
}

/// A tenant offered after a login without a tenant matched several
/// (backend `tenant.discoverOnLogin`).
class LoginTenantOption {
  final String id;
  final String? slug;
  final String? name;

  /// App fields the backend adds with `tenant.discoverOnLogin.describeTenants`
  /// (logo, town, ...). Empty when none.
  final Map<String, dynamic> metadata;

  /// Forgot password without a tenant: the reset token for this tenant's
  /// account (pass it to `NestAuthClient.resetPassword`). Null on a login.
  final String? resetToken;

  const LoginTenantOption({
    required this.id,
    this.slug,
    this.name,
    this.metadata = const {},
    this.resetToken,
  });

  factory LoginTenantOption.fromJson(Map<String, dynamic> json) =>
      LoginTenantOption(
        id: json['id']?.toString() ?? '',
        slug: json['slug'] as String?,
        name: json['name'] as String?,
        metadata: json['metadata'] is Map<String, dynamic>
            ? json['metadata'] as Map<String, dynamic>
            : const {},
        resetToken: json['resetToken'] as String?,
      );
}

/// The result of a `login` / `signup` call.
class AuthResponse {
  final String accessToken;
  final String refreshToken;
  final bool isRequiresMfa;

  /// True when a login without a tenant matched several tenants
  /// (`tenant.discoverOnLogin`). No tokens are present yet: show [tenants],
  /// then call `NestAuthClient.selectLoginTenant`.
  final bool requiresTenantSelection;

  /// With [requiresTenantSelection]: the tenants the credentials matched.
  final List<LoginTenantOption> tenants;

  /// With [requiresTenantSelection]: single-use token for `selectLoginTenant`.
  final String? selectionToken;

  /// With [requiresTenantSelection]: when [selectionToken] expires.
  final DateTime? selectionExpiresAt;

  /// Trusted-device token, returned when MFA was completed with
  /// `trustDevice: true`. The client stores it and sends it on later sign-ins.
  final String? trustToken;

  /// Contact-verification state (`required` → show the verification screen).
  final VerificationState? verification;

  final Map<String, dynamic> raw;

  const AuthResponse({
    required this.accessToken,
    required this.refreshToken,
    required this.isRequiresMfa,
    this.requiresTenantSelection = false,
    this.tenants = const [],
    this.selectionToken,
    this.selectionExpiresAt,
    this.trustToken,
    this.verification,
    required this.raw,
  });

  factory AuthResponse.fromJson(Map<String, dynamic> json) => AuthResponse(
        accessToken: json['accessToken'] as String? ?? '',
        refreshToken: json['refreshToken'] as String? ?? '',
        isRequiresMfa: json['isRequiresMfa'] as bool? ?? false,
        requiresTenantSelection:
            json['requiresTenantSelection'] as bool? ?? false,
        tenants: (json['tenants'] as List<dynamic>? ?? const [])
            .whereType<Map<String, dynamic>>()
            .map(LoginTenantOption.fromJson)
            .toList(),
        selectionToken: json['selectionToken'] as String?,
        selectionExpiresAt: json['expiresAt'] is String
            ? DateTime.tryParse(json['expiresAt'] as String)
            : null,
        trustToken: json['trustToken'] as String?,
        verification: VerificationState.fromJson(json['verification']),
        raw: json,
      );
}
