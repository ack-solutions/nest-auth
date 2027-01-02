// A person's own sessions ("your devices").
//
// No mocks: a real local HTTP server (dart:io) stands in for the backend.

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:nest_auth_flutter/nest_auth_flutter.dart';

void main() {
  late HttpServer server;
  late String baseUrl;
  final seen = <String>[];

  setUpAll(() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    baseUrl = 'http://127.0.0.1:${server.port}';
    server.listen((req) async {
      await utf8.decoder.bind(req).join();
      seen.add('${req.method} ${req.uri.path}');
      req.response.headers.contentType = ContentType.json;
      if (req.method == 'GET' && req.uri.path == '/auth/sessions') {
        req.response.write(jsonEncode([
          {'id': 's-1', 'current': true, 'deviceName': 'Chrome - Mac', 'lastActive': '2027-01-01T08:00:00.000Z'},
          {'id': 's-2', 'current': false, 'deviceName': 'Chrome - Android', 'ipAddress': '10.0.0.2'},
        ]));
      } else if (req.uri.path == '/auth/sessions/missing') {
        req.response.statusCode = 404;
        req.response.write(jsonEncode({'code': 'SESSION_NOT_FOUND', 'message': 'Session not found'}));
      } else {
        req.response.write(jsonEncode({'message': 'ok', 'revoked': 1}));
      }
      await req.response.close();
    });
  });

  tearDownAll(() async => server.close(force: true));
  setUp(seen.clear);

  test('list, end one, end the others', () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    final sessions = await client.listSessions();
    expect(sessions, hasLength(2));
    expect(sessions.first.current, isTrue);
    expect(sessions.first.deviceName, 'Chrome - Mac');
    expect(sessions.first.lastActive, isNotNull);
    expect(sessions.last.ipAddress, '10.0.0.2');

    expect((await client.revokeSession('s-2'))['revoked'], 1);
    expect((await client.revokeOtherSessions())['revoked'], 1);
    expect(seen, ['GET /auth/sessions', 'DELETE /auth/sessions/s-2', 'POST /auth/sessions/revoke-others']);

    await expectLater(
      client.revokeSession('missing'),
      throwsA(isA<NestAuthException>().having((e) => e.code, 'code', 'SESSION_NOT_FOUND')),
    );
  });
}
