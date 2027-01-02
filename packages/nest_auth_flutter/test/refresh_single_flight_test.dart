// Two requests that get 401 at the same time must share ONE refresh.
//
// The backend rotates refresh tokens and treats a second use of the same token
// as reuse (it ends the session by default), so two refreshes with the same
// token sign the person out for no reason.
//
// No mocks: a real local HTTP server (dart:io) stands in for the backend. Like
// the backend, it accepts each refresh token once.

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:nest_auth_flutter/nest_auth_flutter.dart';

void main() {
  late HttpServer server;
  late String baseUrl;
  late List<String> refreshTokensSeen;
  late Set<String> rotated;
  late List<HttpRequest> heldMe;
  late bool refreshFails;

  Future<void> reply(HttpRequest req, int status, Object body) async {
    req.response.statusCode = status;
    req.response.headers.contentType = ContentType.json;
    req.response.write(jsonEncode(body));
    await req.response.close();
  }

  setUp(() async {
    refreshTokensSeen = [];
    rotated = {};
    heldMe = [];
    refreshFails = false;
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    baseUrl = 'http://127.0.0.1:${server.port}';
    server.listen((req) async {
      final raw = await utf8.decoder.bind(req).join();
      if (req.uri.path == '/auth/refresh-token') {
        final token = (jsonDecode(raw) as Map<String, dynamic>)['refreshToken'] as String;
        refreshTokensSeen.add(token);
        if (refreshFails) {
          return reply(req, 503, {'message': 'unavailable'});
        }
        // Like the backend: a token that was already rotated is refused.
        if (!rotated.add(token)) {
          return reply(req, 401, {'code': 'REFRESH_TOKEN_INVALID', 'message': 'rotated or replayed'});
        }
        return reply(req, 200, {'accessToken': 'access-new', 'refreshToken': 'refresh-new'});
      }
      // Authenticated endpoints.
      if (req.headers.value('authorization') == 'Bearer access-new') {
        return reply(req, 200, {'id': 'u-1', 'email': 'a@b.com', 'data': []});
      }
      // The expired token: hold the 401 until both requests are here, so both
      // are refused at the same moment.
      heldMe.add(req);
      if (heldMe.length == 2) {
        for (final held in heldMe) {
          await reply(held, 401, {'message': 'Unauthorized'});
        }
      }
    });
  });

  tearDown(() async => server.close(force: true));

  NestAuthClient seededClient() {
    final storage = InMemoryTokenStorage();
    storage.write('accessToken', 'access-old');
    storage.write('refreshToken', 'refresh-old');
    return NestAuthClient(baseUrl: baseUrl, storage: storage);
  }

  test('two concurrent 401s send one refresh and both calls succeed', () async {
    final client = seededClient();

    final results = await Future.wait([
      client.getSessionUserData(),
      client.listSessions(),
    ]);

    expect(refreshTokensSeen, ['refresh-old']);
    expect((results[0] as SessionUser).id, 'u-1');
    expect(results[1], isA<List<SessionInfo>>());
    expect(await client.storage.read('accessToken'), 'access-new');
    expect(await client.storage.read('refreshToken'), 'refresh-new');
  });

  test('a failed shared refresh is not kept: the next refresh is sent again', () async {
    final client = seededClient();
    refreshFails = true;

    final outcomes = await Future.wait([
      client.getSessionUserData().then<Object>((v) => v, onError: (Object e) => e),
      client.listSessions().then<Object>((v) => v, onError: (Object e) => e),
    ]);
    expect(outcomes, everyElement(isA<NestAuthException>()));
    expect(refreshTokensSeen, ['refresh-old']);
    expect(await client.storage.read('refreshToken'), 'refresh-old');

    refreshFails = false;
    final pair = await client.refresh();
    expect(pair?.accessToken, 'access-new');
    expect(refreshTokensSeen, ['refresh-old', 'refresh-old']);
  });
}
