// NestAuthController.restore(): only a real rejection from the server (401 or
// 403) means "signed out". No network, a server error or a request that never
// answers must not show the sign-in screen: the stored tokens are still good.
//
// No mocks: a real local HTTP server (dart:io) stands in for the backend; a
// real closed port gives the network error.

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:nest_auth_flutter/nest_auth_flutter.dart';

void main() {
  InMemoryTokenStorage seededStorage() {
    final storage = InMemoryTokenStorage();
    storage.write('accessToken', 'seeded-access-token');
    storage.write('refreshToken', 'seeded-refresh-token');
    return storage;
  }

  /// A backend that answers every request with [status].
  Future<String> serverAnswering(int status, {Object body = const {'message': 'x'}}) async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      await utf8.decoder.bind(req).join();
      req.response.statusCode = status;
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(body));
      await req.response.close();
    });
    addTearDown(() => server.close(force: true));
    return 'http://127.0.0.1:${server.port}';
  }

  Future<void> expectTokensKept(InMemoryTokenStorage storage) async {
    expect(await storage.read('accessToken'), 'seeded-access-token');
    expect(await storage.read('refreshToken'), 'seeded-refresh-token');
  }

  test('no network: not unauthenticated, tokens kept, error reported', () async {
    final probe = await ServerSocket.bind('127.0.0.1', 0);
    final deadPort = probe.port;
    await probe.close();

    final storage = seededStorage();
    final auth = NestAuthController(
        NestAuthClient(baseUrl: 'http://127.0.0.1:$deadPort', storage: storage));
    var notified = 0;
    auth.addListener(() => notified++);

    await auth.restore();

    expect(auth.status, AuthStatus.unknown);
    expect(auth.lastError, isA<SocketException>());
    expect(notified, 1);
    await expectTokensKept(storage);
  });

  test('a 500: not unauthenticated, tokens kept, error reported', () async {
    final storage = seededStorage();
    final auth = NestAuthController(
        NestAuthClient(baseUrl: await serverAnswering(500), storage: storage));

    await auth.restore();

    expect(auth.status, AuthStatus.unknown);
    expect(auth.lastError,
        isA<NestAuthException>().having((e) => e.statusCode, 'statusCode', 500));
    await expectTokensKept(storage);
  });

  test('a server that never answers: restore() ends at the request timeout', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final held = <HttpRequest>[];
    server.listen(held.add); // accepted, never answered
    addTearDown(() => server.close(force: true));

    final storage = seededStorage();
    final auth = NestAuthController(NestAuthClient(
      baseUrl: 'http://127.0.0.1:${server.port}',
      storage: storage,
      requestTimeout: const Duration(milliseconds: 200),
    ));

    await auth.restore().timeout(const Duration(seconds: 5));

    expect(auth.status, AuthStatus.unknown);
    expect(auth.lastError, isA<TimeoutException>());
    await expectTokensKept(storage);
  });

  test('the request timeout defaults to 30 seconds', () {
    expect(NestAuthClient(baseUrl: 'http://127.0.0.1:1').requestTimeout,
        const Duration(seconds: 30));
  });

  test('a 401 (the refresh is refused too): unauthenticated', () async {
    final auth = NestAuthController(
        NestAuthClient(baseUrl: await serverAnswering(401), storage: seededStorage()));

    await auth.restore();

    expect(auth.status, AuthStatus.unauthenticated);
  });

  test('a 403: unauthenticated', () async {
    final auth = NestAuthController(
        NestAuthClient(baseUrl: await serverAnswering(403), storage: seededStorage()));

    await auth.restore();

    expect(auth.status, AuthStatus.unauthenticated);
  });

  test('no stored tokens: unauthenticated without a request', () async {
    final auth = NestAuthController(NestAuthClient(baseUrl: 'http://127.0.0.1:1'));

    await auth.restore();

    expect(auth.status, AuthStatus.unauthenticated);
    expect(auth.lastError, isNull);
  });

  test('a later restore() that succeeds clears the error', () async {
    var fail = true;
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      await utf8.decoder.bind(req).join();
      req.response.statusCode = fail ? 502 : 200;
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(fail ? {'message': 'bad gateway'} : {'id': 'u-1'}));
      await req.response.close();
    });
    addTearDown(() => server.close(force: true));

    final auth = NestAuthController(NestAuthClient(
        baseUrl: 'http://127.0.0.1:${server.port}', storage: seededStorage()));

    await auth.restore();
    expect(auth.status, AuthStatus.unknown);
    expect(auth.lastError, isNotNull);

    fail = false;
    await auth.restore();
    expect(auth.status, AuthStatus.authenticated);
    expect(auth.user?.id, 'u-1');
    expect(auth.lastError, isNull);
  });
}
