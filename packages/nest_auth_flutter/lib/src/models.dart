/// A pair of access + refresh tokens returned by the backend.
class TokenPair {
  final String accessToken;
  final String refreshToken;

  const TokenPair({required this.accessToken, required this.refreshToken});
}

/// The serialized session user (`GET /auth/me`). The full payload is kept on
/// [raw] so app-specific fields added via `getSessionUserData` hooks are
/// available without a typed model.
class SessionUser {
  final String id;
  final String? email;
  final String? phone;
  final Map<String, dynamic> raw;

  const SessionUser({
    required this.id,
    this.email,
    this.phone,
    required this.raw,
  });

  factory SessionUser.fromJson(Map<String, dynamic> json) => SessionUser(
        id: json['id']?.toString() ?? '',
        email: json['email'] as String?,
        phone: json['phone'] as String?,
        raw: json,
      );
}

/// A tenant offered after a login without a tenant matched several
/// (backend `tenant.discoverOnLogin`).
class LoginTenantOption {
  final String id;
  final String? slug;
  final String? name;

  const LoginTenantOption({required this.id, this.slug, this.name});

  factory LoginTenantOption.fromJson(Map<String, dynamic> json) =>
      LoginTenantOption(
        id: json['id']?.toString() ?? '',
        slug: json['slug'] as String?,
        name: json['name'] as String?,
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

  final Map<String, dynamic> raw;

  const AuthResponse({
    required this.accessToken,
    required this.refreshToken,
    required this.isRequiresMfa,
    this.requiresTenantSelection = false,
    this.tenants = const [],
    this.selectionToken,
    this.selectionExpiresAt,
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
        raw: json,
      );
}
