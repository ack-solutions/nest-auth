/**
 * Issue #16 — the published build must load in plain Node.js.
 *
 * `tsc` with `moduleResolution: "bundler"` emitted extensionless relative
 * imports (`./types/config.types`), which bundlers accept and Node's ESM
 * resolver rejects with ERR_MODULE_NOT_FOUND. These tests load the BUILT
 * package by name, through its `exports` map, in a child Node process — the
 * same path a consumer's `import` / `require` takes.
 *
 * They need `dist/`: CI runs `pnpm build` before `pnpm test`. Locally, build
 * first (`pnpm -C packages/nest-auth-client build`).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const pkgDir = resolve(__dirname, '../..');
const dist = join(pkgDir, 'dist');
const built = existsSync(join(dist, 'index.js')) && existsSync(join(dist, 'cjs', 'index.js'));

const run = (args: string[]) => execFileSync(process.execPath, args, { cwd: pkgDir, encoding: 'utf8' }).trim();

function jsFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
        const file = join(dir, name);
        if (statSync(file).isDirectory()) return name === 'cjs' ? [] : jsFiles(file);
        return name.endsWith('.js') ? [file] : [];
    });
}

describe.skipIf(!built)('built package loads in Node.js (issue #16)', () => {
    it('import (ESM) resolves every module and exports AuthClient', () => {
        const out = run([
            '--input-type=module',
            '-e',
            'const m = await import("@ackplus/nest-auth-client"); console.log(typeof m.AuthClient)',
        ]);
        expect(out).toBe('function');
    });

    it('require (CommonJS) loads the CJS build and exports AuthClient', () => {
        const out = run(['-e', 'const m = require("@ackplus/nest-auth-client"); console.log(typeof m.AuthClient)']);
        expect(out).toBe('function');
    });

    it('no ESM file has an extensionless relative import', () => {
        const bad = jsFiles(dist).flatMap((file) =>
            [...readFileSync(file, 'utf8').matchAll(/\bfrom\s*['"](\.{1,2}\/[^'"]*)['"]/g)]
                .map((m) => m[1])
                .filter((spec) => !/\.(m|c)?js$|\.json$/.test(spec))
                .map((spec) => `${file}: ${spec}`),
        );
        expect(bad).toEqual([]);
    });
});
