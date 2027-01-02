/**
 * Invites (backend `invite.enabled`): checkInvite / acceptInvite sign the
 * member in like login; the admin calls hit the right routes.
 *
 * No mocks of the client: a real AuthClient over a real local HTTP server.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { AuthClient, MemoryStorage } from '../../src';
import { makeValidJwt } from '../fixtures/jwt.fixtures';

let server: http.Server;
let baseUrl = '';
const seen: Array<{ method: string; url: string; body: any; auth?: string }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ method: req.method!, url: req.url!, body, auth: req.headers.authorization as string | undefined });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/auth/invite/check') {
        if (body.key !== 'good') {
          res.statusCode = 400;
          res.end(JSON.stringify({ code: 'INVITE_INVALID', message: 'This invitation is not valid.' }));
          return;
        }
        res.end(JSON.stringify({ acceptanceToken: 'at-1', acceptWith: 'password', requiresPassword: true, roles: [], expiresAt: new Date().toISOString() }));
        return;
      }
      if (req.url === '/auth/invite/accept') {
        res.end(JSON.stringify({ accessToken: makeValidJwt({ sub: 'u-1' }), refreshToken: makeValidJwt({ sub: 'u-1', type: 'refresh' }), isRequiresMfa: false }));
        return;
      }
      if (req.url!.startsWith('/auth/invites') && req.method === 'GET') {
        res.end(JSON.stringify([{ id: 'i-1', status: 'pending', roleIds: [], keyFormat: 'token', attempts: 0 }]));
        return;
      }
      res.end(JSON.stringify({ id: 'i-1', status: req.url!.endsWith('/revoke') ? 'revoked' : 'pending', message: 'Invitation sent', inviteId: 'i-1', isNewUser: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(async () => new Promise<void>((r) => server.close(() => r())));

const newClient = () => new AuthClient({ baseUrl, accessTokenType: 'header', storage: new MemoryStorage(), autoRefresh: false });

describe('AuthClient — invites', () => {
  it('checkInvite + acceptInvite sign the member in without a prior session', async () => {
    const client = newClient();
    await client.ready();
    const check = await client.checkInvite({ email: 'a@b.c', key: 'good' });
    expect(check.requiresPassword).toBe(true);
    const res = await client.acceptInvite({ acceptanceToken: check.acceptanceToken, password: 'x' });
    expect(res.accessToken).toBeTruthy();
    expect(await client.getAccessToken()).toBe(res.accessToken);
    expect(seen.find((r) => r.url === '/auth/invite/accept')!.body).toEqual({ acceptanceToken: 'at-1', password: 'x' });
  });

  it('a wrong key throws with the server code', async () => {
    const client = newClient();
    await client.ready();
    await expect(client.checkInvite({ email: 'a@b.c', key: 'bad' })).rejects.toMatchObject({ code: 'INVITE_INVALID' });
  });

  it('admin calls use the invite routes', async () => {
    const client = newClient();
    await client.ready();
    await client.acceptInvite({ acceptanceToken: 'at-1' }); // gives the client a session
    seen.length = 0;
    const created = await client.inviteMember({ email: 'new@b.c', roleIds: ['r-1'] });
    expect(created.inviteId).toBe('i-1');
    expect((await client.listInvites('pending'))[0].id).toBe('i-1');
    await client.resendInvite('i-1');
    expect((await client.revokeInvite('i-1')).status).toBe('revoked');
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST /auth/invite',
      'GET /auth/invites?status=pending',
      'POST /auth/invites/i-1/resend',
      'POST /auth/invites/i-1/revoke',
    ]);
    expect(seen.every((r) => r.auth?.startsWith('Bearer '))).toBe(true);
  });
});

describe('AuthClient — own sessions', () => {
  it('list, end one, end the others: the right routes, with the session token', async () => {
    const client = newClient();
    await client.ready();
    await client.acceptInvite({ acceptanceToken: 'at-1' }); // gives the client a session
    seen.length = 0;
    await client.listSessions();
    await client.revokeSession('s-1');
    await client.revokeOtherSessions();
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /auth/sessions',
      'DELETE /auth/sessions/s-1',
      'POST /auth/sessions/revoke-others',
    ]);
    expect(seen.every((r) => r.auth?.startsWith('Bearer '))).toBe(true);
  });
});
