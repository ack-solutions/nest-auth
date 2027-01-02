/**
 * Real integration tests for GitHub OAuth login.
 *
 * NO MOCKS. A real local HTTP server stands in for the GitHub API (configured
 * via the new `github.userApiUrl` / `github.emailsApiUrl` options). The auth
 * code makes real `fetch` calls to it. Real DB, real JWT.
 *
 * Covers: TC-065 (extract primary verified email), TC-066 (no email → 422-ish),
 *         social-login auto-create + repeat-login same-user.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import request from 'supertest';
import { bootTestApp, type TestAppHandle } from '../helpers/boot-test-app';

/** A real GitHub-API stub. Tests set `ghUser` / `ghEmails` before each request. */
let server: Server;
let baseUrl: string;
let ghUser: any = null;
let ghEmails: any[] = [];
let userStatus = 200;
let tokenChecks = 0;
/** A real GitHub token of the same person, issued to SOMEONE ELSE'S app. */
const FOREIGN_TOKEN = 'gho_token_of_another_app';

beforeAll(async () => {
  server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
    };
    if (req.url === '/user') {
      if (userStatus !== 200) return send(userStatus, { message: 'forced' });
      return send(200, ghUser ?? { message: 'no user' });
    }
    if (req.url === '/user/emails') return send(200, ghEmails);
    // GitHub's "check a token": 200 only for a token issued to this app, asked
    // with this app's client id and secret.
    if (req.url === '/applications/test-client/token' && req.method === 'POST') {
      tokenChecks += 1;
      const basic = Buffer.from('test-client:test-secret').toString('base64');
      if (req.headers.authorization !== `Basic ${basic}`) return send(401, { message: 'bad app credentials' });
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const token = JSON.parse(raw || '{}').access_token;
        return token === FOREIGN_TOKEN ? send(404, { message: 'Not Found' }) : send(200, { app: { client_id: 'test-client' } });
      });
      return;
    }
    send(404, { message: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

describe('GitHub OAuth login', () => {
  let handle: TestAppHandle;

  beforeEach(async () => {
    ghUser = null;
    ghEmails = [];
    userStatus = 200;
    handle = await bootTestApp({
      nestAuth: {
        github: {
          clientId: 'test-client',
          clientSecret: 'test-secret',
          redirectUri: 'http://localhost/cb',
          userApiUrl: `${baseUrl}/user`,
          emailsApiUrl: `${baseUrl}/user/emails`,
        } as any,
      },
    });
  });

  afterEach(async () => {
    await handle.close();
  });

  it('TC-065: first GitHub login auto-creates the user and returns tokens', async () => {
    ghUser = { id: 4242, login: 'octocat', name: 'The Octocat', email: 'octo@github.test' };

    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({
        providerName: 'github',
        credentials: { token: 'gh-access-token' },
        createUserIfNotExists: true,
      });

    if (res.status >= 400) {
      // eslint-disable-next-line no-console
      console.error('[github login failure]', res.status, JSON.stringify(res.body, null, 2));
    }
    expect(res.status).toBeLessThan(300);
    const accessToken = res.body.accessToken ?? res.body.tokens?.accessToken;
    expect(accessToken).toBeTypeOf('string');
  });

  it('a token issued to ANOTHER app is refused, though GitHub knows its owner', async () => {
    // The person already has an account here.
    ghUser = { id: 7777, login: 'victim', name: 'Victim', email: 'victim@github.test' };
    const own = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 'own-app-token' }, createUserIfNotExists: true });
    expect(own.status).toBeLessThan(300);

    // GET /user answers for the other app's token too (same person, same id).
    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: FOREIGN_TOKEN }, createUserIfNotExists: true });
    expect(res.status).toBe(401);
    expect(res.body.accessToken).toBeUndefined();
    expect(tokenChecks).toBeGreaterThan(0);
  });

  it('second login with the same GitHub id returns the SAME user (no duplicate)', async () => {
    ghUser = { id: 5555, login: 'repeat', name: 'Repeat User', email: 'repeat@github.test' };

    const first = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 't1' }, createUserIfNotExists: true });
    expect(first.status).toBeLessThan(300);

    const second = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 't2' }, createUserIfNotExists: true });
    expect(second.status).toBeLessThan(300);

    // Exactly one user should exist with that email
    const ds = handle.get(require('typeorm').DataSource);
    const rows = await ds.query(
      `SELECT COUNT(*) as c FROM nest_auth_users WHERE email = 'repeat@github.test'`,
    );
    expect(Number(rows[0].c)).toBe(1);
  });

  it('TC-065: falls back to /user/emails for a verified primary when profile email is private', async () => {
    ghUser = { id: 6, login: 'private-email', name: 'Private', email: null };
    ghEmails = [
      { email: 'secondary@github.test', primary: false, verified: true, visibility: 'private' },
      { email: 'primary@github.test', primary: true, verified: true, visibility: 'private' },
    ];

    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 't' }, createUserIfNotExists: true });

    expect(res.status).toBeLessThan(300);

    const ds = handle.get(require('typeorm').DataSource);
    const rows = await ds.query(
      `SELECT email FROM nest_auth_users WHERE email = 'primary@github.test'`,
    );
    expect(rows.length).toBe(1);
  });

  it('TC-066: GitHub token valid but NO usable email → 4xx with OAUTH_EMAIL_NOT_PUBLIC', async () => {
    ghUser = { id: 7, login: 'no-email', name: 'No Email', email: null };
    ghEmails = []; // no emails at all

    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 't' }, createUserIfNotExists: true });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(JSON.stringify(res.body)).toContain('OAUTH_EMAIL_NOT_PUBLIC');
  });

  it('GitHub rejects the token (401) → login fails 4xx', async () => {
    userStatus = 401;
    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 'bad' }, createUserIfNotExists: true });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  // Account-linking takeover guard (audit #6): a social login whose email matches
  // an EXISTING local account must not auto-attach unless the provider verified it.
  it('BLOCKS auto-linking to an existing account when the provider email is UNVERIFIED', async () => {
    const email = 'link-victim@github.test';
    const signup = await request(handle.httpServer).post('/auth/signup').send({ email, password: 'Victim!123' });
    expect(signup.status).toBeLessThan(300);

    // GitHub asserts the SAME email but as a private, UNVERIFIED address.
    ghUser = { id: 9001, login: 'attacker', name: 'Attacker', email: null };
    ghEmails = [{ email, primary: true, verified: false, visibility: 'private' }];

    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 'attacker-token' }, createUserIfNotExists: true });

    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).toContain('SOCIAL_EMAIL_NOT_VERIFIED');
  });

  it('persists frontend-supplied firstName / lastName / avatarUrl into the new user metadata', async () => {
    // A public GitHub profile email → verified, so a new account is created.
    ghUser = { id: 8080, login: 'profile', name: 'GH Name', email: 'profile-fields@github.test' };

    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({
        providerName: 'github',
        credentials: { token: 't', firstName: 'Ada', lastName: 'Lovelace', avatarUrl: 'https://example.com/a.png' },
        createUserIfNotExists: true,
      });
    expect(res.status).toBeLessThan(300);

    const ds = handle.get(require('typeorm').DataSource);
    const rows = await ds.query(
      `SELECT metadata FROM nest_auth_users WHERE email = 'profile-fields@github.test'`,
    );
    expect(rows.length).toBe(1);
    const meta = typeof rows[0].metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0].metadata;
    expect(meta.firstName).toBe('Ada');
    expect(meta.lastName).toBe('Lovelace');
    expect(meta.avatarUrl).toBe('https://example.com/a.png');
  });

  it('ALLOWS linking to an existing account when the provider VERIFIED the email', async () => {
    const email = 'link-owner@github.test';
    const signup = await request(handle.httpServer).post('/auth/signup').send({ email, password: 'Owner!123' });
    expect(signup.status).toBeLessThan(300);

    // A public GitHub profile email is verified by definition.
    ghUser = { id: 9002, login: 'owner', name: 'Owner', email };

    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 'owner-token' }, createUserIfNotExists: true });

    expect(res.status).toBeLessThan(300);
    expect(res.body.accessToken ?? res.body.tokens?.accessToken).toBeTypeOf('string');
  });

  // REGRESSION (social-login uuid crash): GitHub's `validate()` returns the
  // numeric account id as the subject. The post-validate lookup used to feed
  // that into the `uuid` userId column → `invalid input syntax for type uuid`
  // (500) on Postgres, or a null → 401 on sqljs whenever createUserIfNotExists
  // is false. `GitHubAuthProvider extends SocialAuthProvider` now resolves the
  // existing identity by providerId. Assert an existing user logs in even with
  // signup disabled, and that the stored providerId is the (non-UUID) GH id.
  it('existing GitHub user logs in with createUserIfNotExists:false (uuid-crash regression)', async () => {
    ghUser = { id: 727272, login: 'returning', name: 'Returning', email: 'returning@github.test' };

    const first = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 't-first' }, createUserIfNotExists: true });
    expect(first.status).toBeLessThan(300);

    const second = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'github', credentials: { token: 't-second' }, createUserIfNotExists: false });
    expect(second.status, JSON.stringify(second.body)).toBeLessThan(300);
    expect(second.body.accessToken ?? second.body.tokens?.accessToken).toBeTypeOf('string');

    const ds = handle.get(require('typeorm').DataSource);
    const rows = await ds.query(
      `SELECT "providerId" FROM nest_auth_identities WHERE "provider" = 'github' AND "providerId" = '727272'`,
    );
    expect(rows.length).toBe(1); // the GH numeric id, not a UUID
  });
});
