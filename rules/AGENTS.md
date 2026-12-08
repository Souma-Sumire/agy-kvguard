# agy-kvguard context routing

Use `agy-kvguard_context` (`call_mcp_tool`) to protect the context window alongside `agy-fast`:

- `ctx_execute`: `{ intent?, language?, code?, file?, args?, cwd?, timeoutSec?: 1..300 }` for >16 KB logs/JSON/CSV/API output. Pass `intent` first; <=5 lines inline, else `file` + `args` in `<Artifact Directory Path>/scratch/...` or OS temp.
- `ctx_index` + `ctx_search`: index long docs/URLs once and search relevant snippets.
- `ctx_resume`: after `/compact`, call `ctx_resume` only when full checkpoint/FTS5 handles are needed beyond `[agy-kvguard post-compact anchor]`.
