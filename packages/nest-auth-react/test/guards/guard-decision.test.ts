/**
 * Guards must fire their redirect / access-denied callbacks ONLY on a DEFINITIVE
 * state. The `'unknown'` status (a session check that couldn't complete — server
 * outage) must NEVER trigger a redirect, a guest-page flash, or an access denial:
 * it renders the neutral loading state instead. This is the regression that the
 * original 2.9.0 diff missed — adding `'unknown'` without teaching the guards
 * about it made them treat an outage as logged-out.
 *
 * NO MOCKS — pure decision functions over real status values.
 */
import { describe, it, expect } from 'vitest';
import type { AuthStatus } from '@ackplus/nest-auth-client';
import { decideAuthGuard, decideGuestGuard, decideAccessGuard, decideVerificationGuard, isAuthLoading } from '../../src/guards/guard-decision';

const S = (status: AuthStatus, isLoading = false) => ({ status, isLoading });

describe('AuthGuard decision', () => {
    it('UNKNOWN never redirects — renders loading (the outage guard)', () => {
        expect(decideAuthGuard(S('unknown'))).toEqual({ outcome: 'loading', fireCallback: false });
    });
    it('loading renders loading, no redirect', () => {
        expect(decideAuthGuard(S('loading', true))).toEqual({ outcome: 'loading', fireCallback: false });
    });
    it('authenticated renders children', () => {
        expect(decideAuthGuard(S('authenticated'))).toEqual({ outcome: 'children', fireCallback: false });
    });
    it('unauthenticated (definitive) fires the redirect', () => {
        expect(decideAuthGuard(S('unauthenticated'))).toEqual({ outcome: 'deny', fireCallback: true });
    });
});

describe('GuestGuard decision', () => {
    it('UNKNOWN does NOT flash the login page — renders loading', () => {
        expect(decideGuestGuard(S('unknown'))).toEqual({ outcome: 'loading', fireCallback: false });
    });
    it('guest (unauthenticated) renders children', () => {
        expect(decideGuestGuard(S('unauthenticated'))).toEqual({ outcome: 'children', fireCallback: false });
    });
    it('authenticated (definitive) fires the redirect away', () => {
        expect(decideGuestGuard(S('authenticated'))).toEqual({ outcome: 'deny', fireCallback: true });
    });
    it('add-account mode renders children regardless of status (even unknown)', () => {
        expect(decideGuestGuard(S('unknown'), true)).toEqual({ outcome: 'children', fireCallback: false });
        expect(decideGuestGuard(S('authenticated'), true)).toEqual({ outcome: 'children', fireCallback: false });
    });
});

describe('RequireRole / RequirePermission decision', () => {
    it('UNKNOWN never denies access — renders loading', () => {
        expect(decideAccessGuard(S('unknown'), false)).toEqual({ outcome: 'loading', fireCallback: false });
        expect(decideAccessGuard(S('unknown'), true)).toEqual({ outcome: 'loading', fireCallback: false });
    });
    it('authenticated + has access renders children', () => {
        expect(decideAccessGuard(S('authenticated'), true)).toEqual({ outcome: 'children', fireCallback: false });
    });
    it('authenticated but missing access denies (definitive)', () => {
        expect(decideAccessGuard(S('authenticated'), false)).toEqual({ outcome: 'deny', fireCallback: true });
    });
    it('unauthenticated denies (definitive)', () => {
        expect(decideAccessGuard(S('unauthenticated'), false)).toEqual({ outcome: 'deny', fireCallback: true });
    });
    it('loading renders loading, never denies', () => {
        expect(decideAccessGuard(S('loading', true), false)).toEqual({ outcome: 'loading', fireCallback: false });
    });
});

describe('RequireVerification decision', () => {
    it('a signed-in user who must verify gets the verification screen', () => {
        expect(decideVerificationGuard(S('authenticated'), true)).toEqual({ outcome: 'deny', fireCallback: true });
    });
    it('nothing to verify renders children', () => {
        expect(decideVerificationGuard(S('authenticated'), false)).toEqual({ outcome: 'children', fireCallback: false });
    });
    it('UNKNOWN or loading never shows the verification screen', () => {
        expect(decideVerificationGuard(S('unknown'), true)).toEqual({ outcome: 'loading', fireCallback: false });
        expect(decideVerificationGuard(S('loading', true), true)).toEqual({ outcome: 'loading', fireCallback: false });
    });
    it('signed out is not its concern (AuthGuard handles it)', () => {
        expect(decideVerificationGuard(S('unauthenticated'), true)).toEqual({ outcome: 'children', fireCallback: false });
    });
});

describe('#48 a token renewal does not unmount the page', () => {
    it('the first load and the first profile read are loading', () => {
        expect(isAuthLoading('loading', false, false)).toBe(true);
        expect(isAuthLoading('authenticated', true, false)).toBe(true);
    });
    it('a background profile read, with a profile already shown, is not', () => {
        expect(isAuthLoading('authenticated', true, true)).toBe(false);
        // So every guard keeps its children mounted through a renewal.
        const state = S('authenticated', isAuthLoading('authenticated', true, true));
        expect(decideAuthGuard(state).outcome).toBe('children');
        expect(decideAccessGuard(state, true).outcome).toBe('children');
        expect(decideVerificationGuard(state, false).outcome).toBe('children');
    });
    it('allowWhenAddingAccount keeps the guest form mounted even while loading', () => {
        expect(decideGuestGuard(S('authenticated', true), true)).toEqual({ outcome: 'children', fireCallback: false });
        expect(decideGuestGuard(S('loading', true), true)).toEqual({ outcome: 'children', fireCallback: false });
        // Without it, loading still shows the fallback.
        expect(decideGuestGuard(S('loading', true), false).outcome).toBe('loading');
    });
});
