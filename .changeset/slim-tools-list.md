---
"@j3lte/dutch-data": patch
---

Smaller tools/list (103.8 → 94.9 KB): read-only tools send only `readOnlyHint` and `destructiveHint: false`, and input schemas drop `additionalProperties: true`, `minLength: 1` and the max-safe-integer maximum. Calls are validated as before.
