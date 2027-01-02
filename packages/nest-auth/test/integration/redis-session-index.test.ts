/**
 * Redis store: a person's sessions are found through a per-user set of ids.
 * That set must outlive every session in it. It used to expire with the
 * NEWEST session's first lifetime, while each renewal lengthened only the
 * session itself — so a long-lived session dropped out of the set, and
 * "sign out everywhere" / a password change / the session list no longer
 * reached it.
 *
 * Real Postgres + real Redis. Skipped without Docker.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import Redis from 'ioredis';
import { DOCKER_AVAILABLE, setupRealInfra } from '../helpers/real-infra';
import type { TestAppHandle } from '../helpers/boot-test-app';

const PASSWORD = 'RedisIndex!1word';
const infra = setupRealInfra();

const tokenOf = (body: any): string => body?.accessToken ?? body?.tokens?.accessToken;
const subOf = (token: string): string => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub;

describe.skipIf(!DOCKER_AVAILABLE)('redis session index outlives the sessions in it', () => {
    let app: TestAppHandle;
    let redis: Redis;

    beforeAll(async () => {
        app = await infra.bootInstance({});
        redis = new Redis(infra.info().redisUrl);
    }, 120_000);
    afterAll(async () => { await redis?.quit(); });

    async function signup(email: string) {
        const res = await request(app.httpServer).post('/auth/signup').send({ email, password: PASSWORD });
        if (res.status >= 300) throw new Error(`signup failed: ${JSON.stringify(res.body)}`);
        const token = tokenOf(res.body);
        return { token, refreshToken: res.body.refreshToken as string, userId: subOf(token) };
    }
    const login = (email: string) =>
        request(app.httpServer).post('/auth/login').send({ providerName: 'email', credentials: { email, password: PASSWORD } });
    async function indexKey(userId: string): Promise<string> {
        const keys = await redis.keys(`*user:${userId}`);
        expect(keys.length).toBe(1);
        return keys[0];
    }

    it('a renewed session is put back in the index, so "sign out everywhere" reaches it', async () => {
        const first = await signup('idx-renew@test.local');
        const key = await indexKey(first.userId);

        // What the expiry of the set did: the session lives on, the index is gone.
        await redis.del(key);
        const lost = await request(app.httpServer).get('/auth/sessions').set('Authorization', `Bearer ${first.token}`);
        expect(lost.body).toEqual([]);

        const renewed = await request(app.httpServer).post('/auth/refresh-token').send({ refreshToken: first.refreshToken });
        expect(renewed.status, JSON.stringify(renewed.body?.message)).toBeLessThan(300);
        const token = tokenOf(renewed.body);

        const listed = await request(app.httpServer).get('/auth/sessions').set('Authorization', `Bearer ${token}`);
        expect(listed.body.length).toBe(1);
        expect(await redis.ttl(key)).toBeGreaterThan(60);

        const out = await request(app.httpServer).post('/auth/logout-all').set('Authorization', `Bearer ${token}`).send({});
        expect(out.status).toBeLessThan(300);
        expect((await request(app.httpServer).get('/auth/me').set('Authorization', `Bearer ${token}`)).status).toBe(401);
    });

    it('a new sign-in never shortens the index below a longer session', async () => {
        const first = await signup('idx-shorten@test.local');
        const key = await indexKey(first.userId);

        // An older session that lives much longer than a new one will.
        const long = 400 * 24 * 3600;
        await redis.expire(key, long);

        expect((await login('idx-shorten@test.local')).status).toBeLessThan(300);
        expect(await redis.ttl(key)).toBeGreaterThan(long - 60);
    });
});
