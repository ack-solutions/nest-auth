import 'package:flutter/foundation.dart';

import 'exceptions.dart';
import 'models.dart';
import 'nest_auth_client.dart';

/// Coarse authentication state for driving your widget tree.
enum AuthStatus {
  /// Not determined yet — call [NestAuthController.restore] on app start.
  ///
  /// Also the state after a `restore()` that could not reach the server (no
  /// network, a timeout, a server error): the stored tokens are kept,
  /// [NestAuthController.lastError] has the failure, and `restore()` can be
  /// called again.
  unknown,

  /// A valid session is present.
  authenticated,

  /// No session.
  unauthenticated,
}

/// A reactive wrapper around [NestAuthClient] for Flutter apps.
///
/// It is a [ChangeNotifier], so widgets rebuild automatically when the user
/// signs in or out. Drive your root with a `ListenableBuilder`:
///
/// ```dart
/// final auth = NestAuthController(
///   NestAuthClient(baseUrl: '...', storage: SecureTokenStorage()),
/// );
/// await auth.restore(); // on app start
///
/// ListenableBuilder(
///   listenable: auth,
///   builder: (context, _) {
///     if (auth.status == AuthStatus.unknown) return const SplashScreen();
///     return auth.isAuthenticated ? const HomeScreen() : LoginScreen(auth: auth);
///   },
/// );
/// ```
class NestAuthController extends ChangeNotifier {
  final NestAuthClient client;

  NestAuthController(this.client);

  AuthStatus _status = AuthStatus.unknown;
  SessionUser? _user;
  bool _busy = false;
  Object? _lastError;

  /// Current coarse auth state.
  AuthStatus get status => _status;

  /// The signed-in user, or null.
  SessionUser? get user => _user;

  /// Convenience: `status == authenticated`.
  bool get isAuthenticated => _status == AuthStatus.authenticated;

  /// The user's contact-verification state, or null (signed out, or no policy).
  VerificationState? get verification => _user?.verification;

  /// The user must verify a contact first: show the verification screen.
  bool get requiresVerification => _user?.verification?.required == true;

  /// Check a verification code ([contact] is `email` or `phone`), then reload
  /// the user so [verification] is current.
  Future<void> verifyContact(String contact, String code) async {
    if (contact == 'phone') {
      await client.verifyPhone(code: code);
    } else {
      await client.verifyEmail(code: code);
    }
    await _loadUser();
  }

  /// True while a sign-in / sign-up / sign-out call is in flight.
  bool get isBusy => _busy;

  /// The error thrown by the most recent action (cleared when a new one starts).
  Object? get lastError => _lastError;

  /// Restore a persisted session on app start: if tokens exist, load the user.
  ///
  /// Only a rejection by the server (401 or 403) ends in
  /// [AuthStatus.unauthenticated]. Any other failure (no network, a timeout, a
  /// server error) keeps the stored tokens and leaves [status] as it was,
  /// with the failure in [lastError]: call `restore()` again to retry.
  Future<void> restore() async {
    _lastError = null;
    if (await client.isAuthenticated) {
      try {
        await _loadUser(notify: false);
      } on NestAuthException catch (e) {
        if (e.statusCode == 401 || e.statusCode == 403) {
          _status = AuthStatus.unauthenticated;
        } else {
          _lastError = e;
        }
      } catch (e) {
        _lastError = e;
      }
    } else {
      _status = AuthStatus.unauthenticated;
    }
    notifyListeners();
  }

  /// Register a new account; transitions to [AuthStatus.authenticated] on success.
  Future<void> signup({
    String? email,
    String? phone,
    required String password,
  }) =>
      _run(() async {
        await client.signup(email: email, phone: phone, password: password);
        // `registration.autoLoginAfterSignup: false` makes the account without
        // a session: there is nobody to load.
        if (await client.isAuthenticated) {
          await _loadUser(notify: false);
        }
      });

  /// Log in with a provider (default `email`).
  ///
  /// Returns the backend's [AuthResponse]. When it has
  /// `requiresTenantSelection` (backend `tenant.discoverOnLogin`), the member
  /// is not signed in yet: show `tenants`, then call [selectLoginTenant].
  /// When it has `isRequiresMfa`, finish MFA on [client], then [refreshUser].
  Future<AuthResponse> login({
    String providerName = 'email',
    required Map<String, dynamic> credentials,
    String? tenantId,
  }) =>
      _runWith(() async {
        final res = await client.login(
          providerName: providerName,
          credentials: credentials,
          tenantId: tenantId,
        );
        if (!res.requiresTenantSelection && !res.isRequiresMfa) {
          await _loadUser(notify: false);
        }
        return res;
      });

  /// Convenience email/password login.
  Future<AuthResponse> loginWithEmail(String email, String password,
          {String? tenantId}) =>
      login(
        credentials: {'email': email, 'password': password},
        tenantId: tenantId,
      );

  /// Finish a login that returned `requiresTenantSelection`.
  Future<AuthResponse> selectLoginTenant({
    required String selectionToken,
    required String tenantId,
  }) =>
      _runWith(() async {
        final res = await client.selectLoginTenant(
          selectionToken: selectionToken,
          tenantId: tenantId,
        );
        if (!res.isRequiresMfa) {
          await _loadUser(notify: false);
        }
        return res;
      });

  /// Accept an invite (token from `client.checkInvite`) and sign the member in.
  Future<AuthResponse> acceptInvite({
    required String acceptanceToken,
    String? password,
  }) =>
      _runWith(() async {
        final res = await client.acceptInvite(
          acceptanceToken: acceptanceToken,
          password: password,
        );
        if (!res.isRequiresMfa) {
          await _loadUser(notify: false);
        }
        return res;
      });

  /// Log out and transition to [AuthStatus.unauthenticated].
  Future<void> logout() => _run(() async {
        await client.logout();
        _user = null;
        _status = AuthStatus.unauthenticated;
      });

  /// Re-fetch the current user (e.g. after a profile update).
  Future<void> refreshUser() async {
    await _loadUser();
  }

  // ---------------------------------------------------------------------------

  Future<void> _loadUser({bool notify = true}) async {
    _user = await client.getSessionUserData();
    _status = AuthStatus.authenticated;
    if (notify) notifyListeners();
  }

  Future<void> _run(Future<void> Function() action) => _runWith(action);

  Future<T> _runWith<T>(Future<T> Function() action) async {
    _busy = true;
    _lastError = null;
    notifyListeners();
    try {
      return await action();
    } catch (e) {
      _lastError = e;
      rethrow;
    } finally {
      _busy = false;
      notifyListeners();
    }
  }
}
