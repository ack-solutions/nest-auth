---
"@ackplus/nest-auth-client": minor
"@ackplus/nest-auth-react": minor
"@ackplus/nest-auth-react-native": minor
---

The client packages load in plain Node.js (#16): relative imports in `dist` end in `.js`, and `@ackplus/nest-auth-client` ships a CommonJS build for `require()`. React keeps its per-file `"use client"` directives.
