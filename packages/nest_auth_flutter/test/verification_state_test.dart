// Contact verification (backend `registration.verification`).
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
  var verified = false;

  setUpAll(() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    baseUrl = 'http://127.0.0.1:${server.port}';
    server.listen((req) async {
      final raw = await utf8.decoder.bind(req).join();
      final body = raw.isEmpty ? <String, dynamic>{} : jsonDecode(raw) as Map<String, dynamic>;
      seen.add({'path': req.uri.path, 'body': body, 'auth': req.headers.value('authorization')});
      req.response.headers.contentType = ContentType.json;
      final state = {
        'required': !verified,
        'policy': 'email',
        'pending': verified ? [] : ['email'],
        'missing': [],
      };
      switch (req.uri.path) {
        case '/auth/signup':
          req.response.write(jsonEncode({
            'message': 'created',
            'accessToken': '',
            'refreshToken': '',
            'isRequiresMfa': false,
            'verification': {...state, 'sent': ['email'], 'verificationToken': 'vt-1'},
          }));
          break;
        case '/auth/login':
          req.response.write(jsonEncode({
            'accessToken': _jwt({'sub': 'u-1'}),
            'refreshToken': 'r-1',
            'isRequiresMfa': false,
            'verification': state,
          }));
          break;
        case '/auth/me':
          req.response.write(jsonEncode({'id': 'u-1', 'email': 'a@b.c', 'verification': state}));
          break;
        case '/auth/verify-email':
          verified = true;
          req.response.write(jsonEncode({'message': 'Email verified successfully'}));
          break;
        default:
          req.response.write(jsonEncode({'message': 'ok'}));
      }
      await req.response.close();
    });
  });

  tearDownAll(() async => server.close(force: true));
  setUp(() {
    seen.clear();
    verified = false;
  });

  test('signup without a session: the verificationToken drives send + verify', () async {
    final client = NestAuthClient(baseUrl: baseUrl);
    final res = await client.signup(email: 'a@b.c', password: 'x');
    expect(res.verification?.required, isTrue);
    expect(res.verification?.sent, ['email']);
    final vt = res.verification!.verificationToken!;

    await client.sendEmailVerification(verificationToken: vt);
    await client.verifyEmail(code: '123456', verificationToken: vt);
    expect(seen.firstWhere((r) => r['path'] == '/auth/send-email-verification')['body'], {'verificationToken': 'vt-1'});
    expect(seen.firstWhere((r) => r['path'] == '/auth/verify-email')['body'], {'code': '123456', 'verificationToken': 'vt-1'});
  });

  test('the controller exposes the state and refreshes it after verifying', () async {
    final auth = NestAuthController(NestAuthClient(baseUrl: baseUrl));
    final res = await auth.loginWithEmail('a@b.c', 'x');
    expect(res.verification?.pending, ['email']);
    expect(auth.requiresVerification, isTrue);

    await auth.verifyContact('email', '123456');
    expect(auth.requiresVerification, isFalse);
    expect(auth.verification?.policy, 'email');
  });

  test('no state when the backend has none', () {
    expect(VerificationState.fromJson(null), isNull);
    expect(SessionUser.fromJson({'id': 'x'}).verification, isNull);
  });
}
