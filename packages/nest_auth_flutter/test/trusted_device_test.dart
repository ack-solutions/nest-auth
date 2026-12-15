// Trusted device ("remember this device") and the tenant-discovery follow-ups
// (GitHub #20, #22, #23).
//
// No mocks: a real local HTTP server (dart:io) stands in for the backend,
// records each request's headers and body, and answers.

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:nest_auth_flutter/nest_auth_flutter.dart';

String _jwt(Map<String, dynamic> claims) {
  String part(Object o) =>
      base64Url.encode(utf8.encode(jsonEncode(o))).replaceAll('=', '');
  return '${part({'alg': 'HS256', 'typ': 'JWT'})}.${part(claims)}.sig';
}

void main() {
  late HttpServer server;
  late String baseUrl;
  final seen = <Map<String, dynamic>>[];

  setUpAll(() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    baseUrl = 'http://127.0.0.1:${server.port}';
    server.listen((req) async {
      final raw = await utf8.decoder.bind(req).join();
      final body = raw.isEmpty
          ? <String, dynamic>{}
          : jsonDecode(raw) as Map<String, dynamic>;
      seen.add({
        'path': req.uri.path,
        'body': body,
        'trust': req.headers.value('nest_auth_device_trust'),
      });
      req.response.headers.contentType = ContentType.json;
      final tokens = {
        'accessToken': _jwt({'sub': 'u-1'}),
        'refreshToken': 'refresh-1',
        'isRequiresMfa': false,
      };
      switch (req.uri.path) {
        case '/auth/mfa/verify':
        case '/auth/mfa/verify-recovery-code':
          req.response.write(jsonEncode({
            ...tokens,
            if (body['trustDevice'] == true) 'trustToken': 'trust-abc',
          }));
          break;
        case '/auth/login':
          req.response.write(jsonEncode({
            'requiresTenantSelection': true,
            'tenants': [
              {
                'id': 't-acme',
                'slug': 'acme',
                'name': 'Acme',
                'metadata': {'logoUrl': 'https://cdn/acme.png', 'city': 'Pune'},
              },
              {'id': 't-globex', 'slug': 'globex', 'name': 'Globex'},
            ],
            'selectionToken': 'hdr.secret',
            'expiresAt': '2030-01-01T00:00:00.000Z',
          }));
          break;
        case '/auth/login/select-tenant':
        case '/auth/logout':
          req.response.write(jsonEncode(tokens));
          break;
        case '/auth/forgot-password':
          req.response.write(jsonEncode({'message': 'sent'}));
          break;
        case '/auth/verify-forgot-password-otp':
          req.response.write(jsonEncode({
            'message': 'Choose the account to reset',
            'requiresTenantSelection': true,
            'tenants': [
              {'id': 't-acme', 'name': 'Acme', 'resetToken': 'reset-acme'},
              {'id': 't-globex', 'name': 'Globex', 'resetToken': 'reset-globex'},
            ],
          }));
          break;
        default:
          req.response.statusCode = 404;
          req.response.write('{}');
      }
      await req.response.close();
    });
  });

  tearDownAll(() async => server.close(force: true));
  setUp(seen.clear);

  test('verifyMfa with trustDevice stores the trust token and sends it on the next login',
      () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    expect(await client.trustToken, isNull);

    final res = await client.verifyMfa(otp: '123456', trustDevice: true);
    expect(res.trustToken, 'trust-abc');
    expect(await client.trustToken, 'trust-abc');

    await client.loginWithEmail('a@b.c', 'secret');
    final login = seen.lastWhere((r) => r['path'] == '/auth/login');
    expect(login['trust'], 'trust-abc');

    await client.selectLoginTenant(selectionToken: 'hdr.secret', tenantId: 't-acme');
    final pick = seen.lastWhere((r) => r['path'] == '/auth/login/select-tenant');
    expect(pick['trust'], 'trust-abc');
  });

  test('the trust token survives logout and can be cleared', () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    await client.verifyRecoveryCode(code: 'rec-1', trustDevice: true);
    expect(await client.trustToken, 'trust-abc');

    await client.logout();
    expect(await client.trustToken, 'trust-abc');

    await client.clearTrustToken();
    expect(await client.trustToken, isNull);
    await client.loginWithEmail('a@b.c', 'secret');
    expect(seen.lastWhere((r) => r['path'] == '/auth/login')['trust'], isNull);
  });

  test('without trustDevice nothing is stored', () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    await client.verifyMfa(otp: '123456');
    expect(await client.trustToken, isNull);
  });

  test('a custom header name follows mfa.trustDeviceStorageName', () async {
    final storage = InMemoryTokenStorage();
    await storage.write('trustToken', 'trust-xyz');
    final client = NestAuthClient(
      baseUrl: baseUrl,
      storage: storage,
      trustDeviceHeaderName: 'nest_auth_device_trust',
    );
    await client.loginWithEmail('a@b.c', 'secret');
    expect(seen.last['trust'], 'trust-xyz');
  });

  test('tenant options carry describeTenants metadata', () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    final res = await client.loginWithEmail('a@b.c', 'secret');
    expect(res.tenants.first.metadata['city'], 'Pune');
    expect(res.tenants.last.metadata, isEmpty);
  });

  test('forgot password without a tenant: one reset token per tenant', () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    await client.forgotPassword(email: 'a@b.c');
    expect(seen.last['body'], {'email': 'a@b.c'});

    await client.forgotPassword(email: 'a@b.c', tenantId: 't-acme');
    expect(seen.last['body'], {'email': 'a@b.c', 'tenantId': 't-acme'});

    final verified = await client.verifyForgotPasswordOtp(email: 'a@b.c', code: '123456');
    final tenants = NestAuthClient.resetTenantsOf(verified);
    expect(tenants.map((t) => t.resetToken), ['reset-acme', 'reset-globex']);
  });
}
