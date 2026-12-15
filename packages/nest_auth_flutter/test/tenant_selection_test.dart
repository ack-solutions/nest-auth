// Tenant selection after a login without a tenant (backend
// `tenant.discoverOnLogin`).
//
// No mocks: a real local HTTP server (dart:io) stands in for `/auth/login`
// and `/auth/login/select-tenant`, records each request and answers.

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
      final body = raw.isEmpty ? <String, dynamic>{} : jsonDecode(raw) as Map<String, dynamic>;
      seen.add({'path': req.uri.path, 'body': body});
      req.response.headers.contentType = ContentType.json;
      if (req.uri.path == '/auth/login') {
        req.response.write(jsonEncode({
          'requiresTenantSelection': true,
          'tenants': [
            {'id': 't-acme', 'slug': 'acme', 'name': 'Acme'},
            {'id': 't-globex', 'slug': 'globex', 'name': 'Globex'},
          ],
          'selectionToken': 'hdr.secret',
          'expiresAt': '2030-01-01T00:00:00.000Z',
        }));
      } else if (req.uri.path == '/auth/login/select-tenant') {
        req.response.write(jsonEncode({
          'accessToken': _jwt({'sub': 'u-1', 'tenantId': body['tenantId']}),
          'refreshToken': 'refresh-1',
          'isRequiresMfa': false,
        }));
      } else if (req.uri.path == '/auth/me') {
        req.response.write(jsonEncode({'id': 'u-1', 'email': 'a@b.c'}));
      } else {
        req.response.statusCode = 404;
        req.response.write('{}');
      }
      await req.response.close();
    });
  });

  tearDownAll(() async => server.close(force: true));
  setUp(seen.clear);

  test('login returns the choice and stores no tokens', () async {
    final storage = InMemoryTokenStorage();
    final client = NestAuthClient(baseUrl: baseUrl, storage: storage);

    final res = await client.loginWithEmail('a@b.c', 'pw');
    expect(res.requiresTenantSelection, isTrue);
    expect(res.tenants.map((t) => t.id), ['t-acme', 't-globex']);
    expect(res.tenants.first.name, 'Acme');
    expect(res.selectionToken, 'hdr.secret');
    expect(res.selectionExpiresAt, DateTime.utc(2030));
    expect(await client.isAuthenticated, isFalse);
    expect(seen.single['body'].containsKey('tenantId'), isFalse);
  });

  test('selectLoginTenant posts token + tenant and persists tokens', () async {
    final client = NestAuthClient(baseUrl: baseUrl, storage: InMemoryTokenStorage());
    final res = await client.loginWithEmail('a@b.c', 'pw');

    final done = await client.selectLoginTenant(
      selectionToken: res.selectionToken!,
      tenantId: 't-globex',
    );
    expect(done.accessToken, isNotEmpty);
    expect(await client.isAuthenticated, isTrue);
    expect(seen.last, {
      'path': '/auth/login/select-tenant',
      'body': {'selectionToken': 'hdr.secret', 'tenantId': 't-globex'},
    });
  });

  test('controller stays signed out until a tenant is chosen', () async {
    final controller = NestAuthController(
      NestAuthClient(baseUrl: baseUrl, storage: InMemoryTokenStorage()),
    );
    final res = await controller.loginWithEmail('a@b.c', 'pw');
    expect(res.requiresTenantSelection, isTrue);
    expect(controller.isAuthenticated, isFalse);
    expect(seen.any((r) => r['path'] == '/auth/me'), isFalse);

    await controller.selectLoginTenant(
      selectionToken: res.selectionToken!,
      tenantId: 't-acme',
    );
    expect(controller.isAuthenticated, isTrue);
    expect(controller.user?.id, 'u-1');
  });

  test('socialLogin forwards tenantId when given', () async {
    final client = NestAuthClient(baseUrl: baseUrl, storage: InMemoryTokenStorage());
    await client.socialLogin('google', 'id-token', tenantId: 't-acme');
    expect(seen.single['body']['tenantId'], 't-acme');
  });
}
