# @ackplus/nest-auth-react-native

## 2.22.1

### Patch Changes

- Updated dependencies [b09112b]
- Updated dependencies [c0d4fb0]
  - @ackplus/nest-auth-contracts@2.23.0
  - @ackplus/nest-auth-client@2.23.0
  - @ackplus/nest-auth-react@2.23.0

## 2.21.1

### Patch Changes

- Updated dependencies [0c57058]
  - @ackplus/nest-auth-contracts@2.22.0
  - @ackplus/nest-auth-client@2.22.0
  - @ackplus/nest-auth-react@2.22.0

## 2.20.1

### Patch Changes

- Updated dependencies [771de17]
- Updated dependencies [e2cc959]
  - @ackplus/nest-auth-contracts@2.21.0
  - @ackplus/nest-auth-client@2.21.0
  - @ackplus/nest-auth-react@2.21.0

## 2.19.1

### Patch Changes

- Updated dependencies [8ffbc09]
- Updated dependencies [2a52243]
  - @ackplus/nest-auth-contracts@2.20.0
  - @ackplus/nest-auth-client@2.20.0
  - @ackplus/nest-auth-react@2.20.0

## 2.19.0

### Minor Changes

- 34512de: The client packages load in plain Node.js (#16): relative imports in `dist` end in `.js`, and `@ackplus/nest-auth-client` ships a CommonJS build for `require()`. React keeps its per-file `"use client"` directives.

### Patch Changes

- Updated dependencies [34512de]
- Updated dependencies [34512de]
- Updated dependencies [34512de]
  - @ackplus/nest-auth-contracts@2.19.0
  - @ackplus/nest-auth-client@2.19.0
  - @ackplus/nest-auth-react@2.19.0

## 2.18.0

### Patch Changes

- @ackplus/nest-auth-client@2.18.0
- @ackplus/nest-auth-react@2.18.0
- @ackplus/nest-auth-contracts@2.18.0

## 2.15.1

### Patch Changes

- Updated dependencies [152ea50]
  - @ackplus/nest-auth-contracts@2.16.0
  - @ackplus/nest-auth-client@2.16.0
  - @ackplus/nest-auth-react@2.16.0

## 2.14.2

### Patch Changes

- Updated dependencies [2faf2cb]
  - @ackplus/nest-auth-client@2.15.0
  - @ackplus/nest-auth-react@2.15.0
  - @ackplus/nest-auth-contracts@2.15.0

## 2.14.1

### Patch Changes

- Updated dependencies [6365a54]
  - @ackplus/nest-auth-client@2.14.1
  - @ackplus/nest-auth-react@2.14.1
  - @ackplus/nest-auth-contracts@2.14.1

## 2.13.2

### Patch Changes

- @ackplus/nest-auth-client@2.14.0
- @ackplus/nest-auth-react@2.14.0
- @ackplus/nest-auth-contracts@2.14.0

## 2.13.1

### Patch Changes

- @ackplus/nest-auth-client@2.13.1
- @ackplus/nest-auth-react@2.13.1
- @ackplus/nest-auth-contracts@2.13.1

## 2.12.1

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-contracts@2.13.0
  - @ackplus/nest-auth-client@2.13.0
  - @ackplus/nest-auth-react@2.13.0

## 2.11.2

### Patch Changes

- @ackplus/nest-auth-client@2.12.0
- @ackplus/nest-auth-react@2.12.0
- @ackplus/nest-auth-contracts@2.12.0

## 2.11.1

### Patch Changes

- @ackplus/nest-auth-client@2.11.1
- @ackplus/nest-auth-react@2.11.1
- @ackplus/nest-auth-contracts@2.11.1

## 2.10.5

### Patch Changes

- Updated dependencies [4cd5b27]
  - @ackplus/nest-auth-contracts@2.11.0
  - @ackplus/nest-auth-client@2.11.0
  - @ackplus/nest-auth-react@2.11.0

## 2.10.4

### Patch Changes

- @ackplus/nest-auth-client@2.10.4
- @ackplus/nest-auth-react@2.10.4
- @ackplus/nest-auth-contracts@2.10.4

## 2.10.3

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-contracts@2.10.3
  - @ackplus/nest-auth-client@2.10.3
  - @ackplus/nest-auth-react@2.10.3

## 2.10.2

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.10.2
  - @ackplus/nest-auth-react@2.10.2
  - @ackplus/nest-auth-contracts@2.10.2

## 2.10.1

### Patch Changes

- No SDK changes — lockstep bump for the refresh-token-401 fix (see `@ackplus/nest-auth@2.10.1`).
  - @ackplus/nest-auth-client@2.10.1
  - @ackplus/nest-auth-react@2.10.1
  - @ackplus/nest-auth-contracts@2.10.1

## 2.10.0

### Minor Changes

- Inherits `verifyRecoveryCode` from the shared client + React provider (recovery
  code as a backup authenticator). No RN-specific change.
  - @ackplus/nest-auth-client@2.10.0
  - @ackplus/nest-auth-react@2.10.0
  - @ackplus/nest-auth-contracts@2.10.0

## 2.9.2

### Patch Changes

- No SDK changes — lockstep version bump for the backend MFA config fix (see `@ackplus/nest-auth@2.9.2`).
  - @ackplus/nest-auth-client@2.9.2
  - @ackplus/nest-auth-react@2.9.2
  - @ackplus/nest-auth-contracts@2.9.2

## 2.9.1

### Patch Changes

- No SDK changes — lockstep version bump for the backend MFA hardening patch (see `@ackplus/nest-auth@2.9.1`).
  - @ackplus/nest-auth-client@2.9.1
  - @ackplus/nest-auth-react@2.9.1
  - @ackplus/nest-auth-contracts@2.9.1

## 2.9.0

### Minor Changes

- Inherits the session-preservation fix from `@ackplus/nest-auth-client@2.9.0`
  and `@ackplus/nest-auth-react@2.9.0`: a network failure, timeout, or `5xx`
  during refresh/verify no longer destroys stored tokens or logs the user out —
  only a definitive 401/403 does. Pinned with a regression test through
  `createNestAuthClient`.
  - @ackplus/nest-auth-client@2.9.0
  - @ackplus/nest-auth-react@2.9.0
  - @ackplus/nest-auth-contracts@2.9.0

## 2.8.0

### Minor Changes

- Social login accepts `firstName` / `lastName` / `avatarUrl` (via the shared `AuthClient`). Part of the 2.8.0 security-hardening release.
- Updated dependencies
  - @ackplus/nest-auth-client@2.8.0

## 2.7.6

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.6
  - @ackplus/nest-auth-react@2.7.6
  - @ackplus/nest-auth-contracts@2.7.6

## 2.7.5

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.5
  - @ackplus/nest-auth-react@2.7.5
  - @ackplus/nest-auth-contracts@2.7.5

## 2.7.4

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.4
  - @ackplus/nest-auth-react@2.7.4
  - @ackplus/nest-auth-contracts@2.7.4

## 2.7.3

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.3
  - @ackplus/nest-auth-react@2.7.3
  - @ackplus/nest-auth-contracts@2.7.3

## 2.7.2

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.2
  - @ackplus/nest-auth-react@2.7.2
  - @ackplus/nest-auth-contracts@2.7.2

## 2.7.1

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.1
  - @ackplus/nest-auth-react@2.7.1
  - @ackplus/nest-auth-contracts@2.7.1

## 2.6.1

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.0
  - @ackplus/nest-auth-react@2.7.0
  - @ackplus/nest-auth-contracts@2.7.0

## 2.5.3

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.6.0
  - @ackplus/nest-auth-react@2.6.0
  - @ackplus/nest-auth-contracts@2.6.0

## 2.5.2

### Patch Changes

- @ackplus/nest-auth-client@2.5.2
- @ackplus/nest-auth-react@2.5.2
- @ackplus/nest-auth-contracts@2.5.2
