---
id: 029
priority: P1
area: packaging
status: fixed
package: '@ackplus/nest-auth-client, @ackplus/nest-auth-react, @ackplus/nest-auth-react-native'
title: 'Client packages fail to load in Node.js: extensionless relative imports in dist (GitHub #16)'
---

> **Upstream:** [ack-solutions/nest-auth#16](https://github.com/ack-solutions/nest-auth/issues/16). Fixed in 2.19.0.

## Summary

`node --input-type=module -e 'import("@ackplus/nest-auth-client")'` failed with `ERR_MODULE_NOT_FOUND` on `dist/types/config.types`. The three client packages are `"type": "module"` and built with `tsc` using `moduleResolution: "bundler"`, which emits relative specifiers without extensions. Bundlers resolve them; Node's ESM resolver does not. The `require` export condition also pointed at the ESM file.

## Where

- `packages/nest-auth-client/package.json`, `packages/nest-auth-react/package.json`, `packages/nest-auth-react-native/package.json` — build scripts and `exports`.
- `@ackplus/nest-auth-contracts` was unaffected (it bundles with `tsup`).

## Impact

Anything that loads the packages through Node rather than a bundler — a Node backend or script using the JS client, SSR, test runners without a transform — crashed at import, although the README promises Node support.

## Fix

- `scripts/fix-esm-extensions.mjs` runs after `tsc` and rewrites every relative specifier in the emitted `.js` / `.d.ts` to the file on disk (`./x.js` or `./x/index.js`). It fails the build if a specifier cannot be resolved.
- Output stays file-per-file, deliberately: `@ackplus/nest-auth-react` exports both client components (each with its own `"use client"`) and server-side Next.js helpers, which one bundle with a `"use client"` banner would break.
- `@ackplus/nest-auth-client` adds a CommonJS build (`tsconfig.cjs.json` → `dist/cjs`, with a `{"type":"commonjs"}` marker) for the `require` condition, with its own `.d.ts`.
- React / React Native: `require` replaced by `default`, pointing at the now-valid ESM (loadable with `require()` on Node ≥ 20.19 / 22.12).
- Each package exports `./package.json`.
- No new dependency (tsup was not added to the client, to keep the lockfile unchanged).

## Verification

- `packages/nest-auth-client/test/package/node-resolution.test.ts`: `import` and `require` of the built package by name in a child Node process, and no extensionless relative import anywhere in `dist`. Rebuilding without the fixer turns 2 of 3 red.
- `packages/nest-auth-react/test/package/node-resolution.test.ts`: `import` of the built package, and `"use client"` kept on client modules but not on the Next.js server helpers.
- Manual: `pnpm pack` of contracts + client, unpacked into an empty folder: `import` and `require` both return `AuthClient`.
