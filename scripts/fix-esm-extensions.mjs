#!/usr/bin/env node
/**
 * Make a `tsc` ESM build loadable by Node.
 *
 * The packages compile with `moduleResolution: "bundler"`, which lets source
 * write `import './client/auth-client'` — fine for bundlers, rejected by
 * Node's ESM resolver (ERR_MODULE_NOT_FOUND, issue #16). This rewrites every
 * relative specifier in the emitted `.js` and `.d.ts` files to the file that
 * exists on disk: `./x` → `./x.js`, or `./x/index.js` for a directory.
 *
 * File-per-file output is kept on purpose (no bundling): each React module
 * keeps its own `"use client"` directive, which a single bundle cannot do
 * while the package also exports server-side Next.js helpers.
 *
 * Usage: node scripts/fix-esm-extensions.mjs <distDir> [--cjs]
 *   --cjs  also write `{"type":"commonjs"}` into <distDir>/package.json, for a
 *          CommonJS build placed inside a `"type": "module"` package.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [, , distArg, ...flags] = process.argv;
if (!distArg) {
    console.error('usage: fix-esm-extensions.mjs <distDir> [--cjs]');
    process.exit(1);
}
const dist = resolve(distArg);
const cjs = flags.includes('--cjs');

if (cjs) {
    writeFileSync(join(dist, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2) + '\n');
}

/** `from './x'`, `import('./x')`, `require('./x')`, `export * from './x'`. */
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]*)\2/g;

function resolveSpecifier(fromFile, spec, isDts) {
    if (/\.(m|c)?js$|\.json$/.test(spec)) return spec;
    const base = resolve(dirname(fromFile), spec);
    // A declaration file points at the module's `.js` path too; TypeScript
    // maps it back to the `.d.ts` next to it.
    const probe = isDts ? ['.d.ts', '.js'] : ['.js'];
    for (const ext of probe) {
        if (existsSync(base + ext)) return spec + '.js';
    }
    for (const ext of probe) {
        if (existsSync(join(base, 'index' + ext))) return spec.replace(/\/$/, '') + '/index.js';
    }
    return spec;
}

let changed = 0;
const unresolved = [];

function walk(dir) {
    for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        if (statSync(file).isDirectory()) {
            walk(file);
            continue;
        }
        const isDts = name.endsWith('.d.ts');
        if (!isDts && !name.endsWith('.js')) continue;
        const src = readFileSync(file, 'utf8');
        const out = src.replace(SPECIFIER, (match, lead, quote, spec) => {
            const next = resolveSpecifier(file, spec, isDts);
            if (next === spec && !/\.(m|c)?js$|\.json$/.test(spec)) unresolved.push(`${file}: ${spec}`);
            return `${lead}${quote}${next}${quote}`;
        });
        if (out !== src) {
            writeFileSync(file, out);
            changed++;
        }
    }
}

walk(dist);

if (unresolved.length) {
    console.error(`fix-esm-extensions: could not resolve ${unresolved.length} specifier(s):\n  ${unresolved.join('\n  ')}`);
    process.exit(1);
}
console.log(`fix-esm-extensions: ${changed} file(s) updated in ${distArg}${cjs ? ' (commonjs)' : ''}`);
