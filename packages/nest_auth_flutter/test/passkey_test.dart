// Passkeys (backend `passkey.enabled`): the server half of each ceremony.
//
// No mocks: a real local HTTP server (dart:io) stands in for the backend. The
// platform prompt (a passkey plugin in a real app) is a plain map here.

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
      seen.add({'method': req.method, 'path': req.uri.path, 'body': body, 'auth': req.headers.value('authorization')});
      req.response.headers.contentType = ContentType.json;
      final path = req.uri.path;
      final tokens = {'accessToken': _jwt({'sub': 'u-1'}), 'refreshToken': 'r-1', 'isRequiresMfa': false};
      if (path.endsWith('/options')) {
        req.response.write(jsonEncode({'challengeId': 'c-1', 'options': {'challenge': 'abc', 'rpId': 'test.local'}}));
      } else if (path == '/auth/passkey/login/verify') {
        if ((body['response'] as Map)['id'] != 'cred-1') {
          req.response.statusCode = 401;
          req.response.write(jsonEncode({'code': 'PASSKEY_VERIFICATION_FAILED', 'message': 'no'}));
        } else {
          req.response.write(jsonEncode(tokens));
        }
      } else if (path == '/auth/passkey/register/verify') {
        req.response.write(jsonEncode(body['acceptanceToken'] != null ? tokens : {'id': 'p-1', 'label': body['label']}));
      } else if (path == '/auth/passkeys') {
        req.response.write(jsonEncode([{'id': 'p-1', 'label': 'Phone', 'backedUp': true, 'createdAt': '2026-12-28T00:00:00.000Z'}]));
      } else {
        req.response.write(jsonEncode({'message': 'Passkey removed', 'revokedSessions': 1}));
      }
      await req.response.close();
    });
  });

  tearDownAll(() async => server.close(force: true));
  setUp(seen.clear);

  test('sign in: options, then verify with the platform response', () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    final start = await client.passkeyLoginOptions();
    expect(start.challengeId, 'c-1');
    expect(start.options['rpId'], 'test.local');

    final res = await client.passkeyLoginVerify(challengeId: start.challengeId, response: {'id': 'cred-1'});
    expect(res.accessToken, isNotEmpty);
    expect(await client.isAuthenticated, isTrue);
    expect(seen.last['body'], {'challengeId': 'c-1', 'response': {'id': 'cred-1'}});

    await expectLater(
      client.passkeyLoginVerify(challengeId: 'c-1', response: {'id': 'other'}),
      throwsA(isA<NestAuthException>().having((e) => e.code, 'code', 'PASSKEY_VERIFICATION_FAILED')),
    );
  });

  test('accepting an invite with a passkey signs in; then add, list and remove', () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    final start = await client.passkeyRegisterOptions(acceptanceToken: 'at-1');
    final joined = await client.passkeyRegisterVerify(
        challengeId: start.challengeId, response: {'id': 'cred-1'}, acceptanceToken: 'at-1');
    expect(AuthResponse.fromJson(joined).accessToken, isNotEmpty);
    expect(await client.isAuthenticated, isTrue);
    expect(seen.first['auth'], isNull); // no session needed with the invite token

    seen.clear();
    final again = await client.passkeyRegisterOptions();
    final added = await client.passkeyRegisterVerify(challengeId: again.challengeId, response: {'id': 'cred-2'}, label: 'Phone');
    expect(added['id'], 'p-1');
    expect(seen.every((r) => (r['auth'] as String?)?.startsWith('Bearer ') ?? false), isTrue);

    final list = await client.listPasskeys();
    expect(list.single.label, 'Phone');
    expect(list.single.backedUp, isTrue);
    expect((await client.removePasskey('p-1'))['revokedSessions'], 1);
    expect(seen.last['method'], 'DELETE');
    expect(seen.last['path'], '/auth/passkeys/p-1');
  });
}
