// Invites (backend `invite.enabled`): check the key, then accept.
//
// No mocks: a real local HTTP server (dart:io) stands in for the backend.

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
      seen.add({'path': req.uri.path, 'body': body, 'auth': req.headers.value('authorization')});
      req.response.headers.contentType = ContentType.json;
      switch (req.uri.path) {
        case '/auth/invite/check':
          if (body['key'] != 'ABCD-2345') {
            req.response.statusCode = 400;
            req.response.write(jsonEncode({'code': 'INVITE_INVALID', 'message': 'This invitation is not valid.'}));
            break;
          }
          req.response.write(jsonEncode({
            'acceptanceToken': 'at-1',
            'acceptWith': 'passwordless',
            'requiresPassword': false,
            'email': body['email'],
            'roles': [{'id': 'r1', 'name': 'editor'}],
            'expiresAt': '2027-01-01T00:00:00.000Z',
            'metadata': {'team': 'ops'},
          }));
          break;
        case '/auth/invite/accept':
          req.response.write(jsonEncode({
            'accessToken': _jwt({'sub': 'u-1'}),
            'refreshToken': 'r-1',
            'isRequiresMfa': false,
          }));
          break;
        case '/auth/me':
          req.response.write(jsonEncode({'id': 'u-1', 'email': 'a@b.c'}));
          break;
        default:
          req.response.write(jsonEncode({'message': 'ok'}));
      }
      await req.response.close();
    });
  });

  tearDownAll(() async => server.close(force: true));
  setUp(seen.clear);

  test('checkInvite then acceptInvite signs the member in', () async {
    final auth = NestAuthController(NestAuthClient(baseUrl: baseUrl));
    final check = await auth.client.checkInvite(email: 'a@b.c', key: 'ABCD-2345');
    expect(check.acceptanceToken, 'at-1');
    expect(check.requiresPassword, isFalse);
    expect(check.roles, ['editor']);
    expect(check.metadata['team'], 'ops');
    expect(check.expiresAt, isNotNull);

    final res = await auth.acceptInvite(acceptanceToken: check.acceptanceToken);
    expect(res.accessToken, isNotEmpty);
    expect(auth.isAuthenticated, isTrue);
    expect(seen.firstWhere((r) => r['path'] == '/auth/invite/check')['body'], {'email': 'a@b.c', 'key': 'ABCD-2345'});
    expect(seen.firstWhere((r) => r['path'] == '/auth/invite/accept')['body'], {'acceptanceToken': 'at-1'});
    // Neither call needs a session.
    expect(seen.firstWhere((r) => r['path'] == '/auth/invite/check')['auth'], isNull);
  });

  test('a wrong key surfaces the server code', () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    await expectLater(
      client.checkInvite(email: 'a@b.c', key: 'nope'),
      throwsA(isA<NestAuthException>().having((e) => e.code, 'code', 'INVITE_INVALID')),
    );
  });
}
