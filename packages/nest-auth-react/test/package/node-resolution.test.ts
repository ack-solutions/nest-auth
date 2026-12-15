/**
 * Issue #16 — the built React package must load in plain Node.js (SSR, test
 * runners), and every client module must keep its own `"use client"`
 * directive: the build stays file-per-file because the package also exports
 * server-side Next.js helpers, which a single "use client" bundle would break.
 *
 * Needs `dist/` (CI builds before testing).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const pkgDir = resolve(__dirname, '../..');
const dist = join(pkgDir, 'dist');
const built = existsSync(join(dist, 'index.js'));

describe.skipIf(!built)('built React package loads in Node.js (issue #16)', () => {
    it('import resolves every module', () => {
        const out = execFileSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                'const m = await import("@ackplus/nest-auth-react"); console.log([typeof m.AuthProvider, typeof m.createNextAuthHelpers].join(","))',
            ],
            { cwd: pkgDir, encoding: 'utf8' },
        ).trim();
        expect(out).toBe('function,function');
    });

    it('client modules keep "use client"; server helpers do not get it', () => {
        expect(readFileSync(join(dist, 'context/auth-provider.js'), 'utf8')).toMatch(/^["']use client["'];/);
        expect(readFileSync(join(dist, 'next/create-next-auth-helpers.js'), 'utf8')).not.toMatch(/^["']use client["']/);
    });
});
