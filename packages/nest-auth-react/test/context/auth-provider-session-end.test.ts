// @vitest-environment happy-dom
/**
 * Provider bugs found by the pre-release review of 2.23:
 *
 *   1. a session that ended mid-use (the server rejected a token renewal) left
 *      the provider `authenticated` with the old profile;
 *   2. one failed `/auth/me` after a token renewal (network, 5xx) wiped the
 *      roles and permissions of a person who was still signed in;
 *   3. `signup()` rejected when the server creates the account without signing
 *      the person in (`registration.autoLoginAfterSignup: false`).
 *
 * NO MOCKS — real `AuthClient`s talk to a real Node HTTP server standing in for
 * the backend; the provider is rendered with react-dom into happy-dom.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import React, { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AuthClient, MemoryStorage } from '@ackplus/nest-auth-client';
import { AuthProvider } from '../../src/context/auth-provider';
import { AuthContext } from '../../src/context/auth-context';
import { useHasPermission } from '../../src/hooks/use-has-role';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const USER = { id: 'user-a', email: 'a@test.local', permissions: ['x.manage'] };

let server: Server;
let baseUrl: string;
/** The session was ended on the server: every token is refused from now on. */
let revoked = false;
/** Status `/auth/me` answers with (200 = the profile). */
let meStatus = 200;
let renewals = 0;

beforeAll(async () => {
    server = createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            return res.end();
        }
        const send = (status: number, body: unknown) => {
            res.statusCode = status;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(body));
        };
        req.on('data', () => undefined);
        req.on('end', () => {
            if (req.url === '/auth/login') return send(200, { accessToken: 'tok-0', refreshToken: 'refresh-0', isRequiresMfa: false });
            // What the server answers with `registration.autoLoginAfterSignup: false`.
            if (req.url === '/auth/signup') return send(200, { message: 'Signup successful', accessToken: '', refreshToken: '', isRequiresMfa: false });
            if (req.url === '/auth/logout') return send(200, { message: 'ok' });
            if (revoked) return send(401, { message: 'session ended' });
            if (req.url === '/auth/refresh-token') {
                renewals++;
                return send(200, { accessToken: `tok-${renewals}`, refreshToken: `refresh-${renewals}` });
            }
            if (!/^Bearer tok-/.test(req.headers.authorization ?? '')) return send(401, { message: 'unauthorized' });
            if (req.url === '/auth/verify-session') return send(200, { valid: true, userId: USER.id });
            if (req.url === '/auth/me') return meStatus === 200 ? send(200, USER) : send(meStatus, { message: 'unavailable' });
            send(404, { message: 'not found' });
        });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
    revoked = false;
    meStatus = 200;
    renewals = 0;
});

function newClient(): AuthClient {
    return new AuthClient({ baseUrl, accessTokenType: 'header', storage: new MemoryStorage() } as any);
}

async function signedInClient(): Promise<AuthClient> {
    const client = newClient();
    await client.login({ providerName: 'email', credentials: { email: USER.email, password: 'pw' } } as any);
    return client;
}

type Frame = { status: string; email: string | null; canManage: boolean };

async function renderProvider(client: AuthClient) {
    const frames: Frame[] = [];
    const ctxRef: { current: any } = { current: null };
    let unauthenticatedCalls = 0;

    function Probe() {
        const ctx = useContext(AuthContext);
        ctxRef.current = ctx;
        const canManage = useHasPermission('x.manage');
        frames.push({ status: ctx.status, email: ctx.sessionData?.email ?? null, canManage });
        return null;
    }

    const root: Root = createRoot(document.createElement('div'));
    await act(async () => {
        root.render(React.createElement(AuthProvider, {
            client,
            onUnauthenticated: () => { unauthenticatedCalls++; },
            children: React.createElement(Probe),
        }));
    });
    return {
        frames,
        ctxRef,
        last: () => frames[frames.length - 1],
        unauthenticatedCalls: () => unauthenticatedCalls,
        unmount: () => act(async () => root.unmount()),
    };
}

/** Poll (inside act) until `predicate` holds, so the tests don't race a loaded machine. */
async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await act(() => new Promise<void>((r) => setTimeout(r, 20)));
    }
}
const settle = (ms = 150) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

async function renderSignedIn() {
    const client = await signedInClient();
    const view = await renderProvider(client);
    await waitUntil(() => view.last().status === 'authenticated' && view.last().email === USER.email, 'signed in');
    return { client, view };
}

describe('AuthProvider — a session that ends mid-use', () => {
    it('a renewal the server rejects signs the provider out and calls onUnauthenticated once', async () => {
        const { client, view } = await renderSignedIn();
        expect(view.last().canManage).toBe(true);

        revoked = true;
        // Any request of the app does this: 401, then a renewal that is refused.
        await act(async () => { await client.listSessions().catch(() => undefined); });
        await settle();

        // Before the fix: { status: 'authenticated', email: 'a@test.local', canManage: true }.
        expect(view.last()).toEqual({ status: 'unauthenticated', email: null, canManage: false });
        expect(view.ctxRef.current.session).toBeNull();
        expect(view.unauthenticatedCalls()).toBe(1);
        await view.unmount();
    });

    it('verifySession() on an ended session calls onUnauthenticated once, not twice', async () => {
        const { view } = await renderSignedIn();

        revoked = true;
        await act(async () => { await view.ctxRef.current.verifySession(); });
        await settle();

        expect(view.last().status).toBe('unauthenticated');
        expect(view.unauthenticatedCalls()).toBe(1);
        await view.unmount();
    });

    it('logout() the app called does not call onUnauthenticated', async () => {
        const { view } = await renderSignedIn();

        await act(async () => { await view.ctxRef.current.logout(); });
        await settle();

        expect(view.last()).toEqual({ status: 'unauthenticated', email: null, canManage: false });
        expect(view.unauthenticatedCalls()).toBe(0);
        await view.unmount();
    });

    it('stops listening when unmounted', async () => {
        const { client, view } = await renderSignedIn();
        await view.unmount();

        revoked = true;
        await client.listSessions().catch(() => undefined);
        await new Promise((r) => setTimeout(r, 50));

        expect(view.unauthenticatedCalls()).toBe(0);
    });
});

describe('AuthProvider — a profile read that fails after a token renewal', () => {
    it('keeps the roles and permissions when /auth/me fails with 503', async () => {
        const { client, view } = await renderSignedIn();
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', onUnhandled);

        try {
            meStatus = 503;
            await act(async () => { await client.refresh(); });
            await settle();

            expect(renewals).toBe(1);
            // Before the fix: { status: 'authenticated', email: null, canManage: false }.
            expect(view.last()).toEqual({ status: 'authenticated', email: USER.email, canManage: true });
            expect(view.ctxRef.current.error?.kind).toBe('indeterminate');
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
        await view.unmount();
    });

    it('still drops the profile when the server refuses the read (403)', async () => {
        const { view } = await renderSignedIn();

        meStatus = 403;
        await act(async () => { await view.ctxRef.current.getSessionData().catch(() => undefined); });
        await settle();

        expect(view.last().email).toBeNull();
        expect(view.last().canManage).toBe(false);
        await view.unmount();
    });
});

describe('AuthProvider — signup without a session (`registration.autoLoginAfterSignup: false`)', () => {
    it('resolves with the server answer and leaves the person signed out', async () => {
        const view = await renderProvider(newClient());
        await waitUntil(() => view.last().status === 'unauthenticated', 'first verify');

        let response: any;
        await act(async () => {
            response = await view.ctxRef.current.signup({ email: 'new@test.local', password: 'pw' });
        });
        await settle();

        // Before the fix: signup() rejected with the 401 of /auth/me.
        expect(response.message).toBe('Signup successful');
        expect(view.last().status).toBe('unauthenticated');
        expect(view.ctxRef.current.error).toBeNull();
        await view.unmount();
    });
});
