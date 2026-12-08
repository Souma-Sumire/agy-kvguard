---
name: agy-kvguard
description: Filter large logs/outputs in a sandbox, search indexed docs with FTS5, recover post-compact context, and keep KV-cache warm.
---

# agy-kvguard (Context & Cache Guard)

## Filter large output

On `agy-kvguard_context`, call `ctx_execute` with `intent` first. Inline `code` (`<=5` lines / ~400 chars) supports `javascript`/`nodejs`, `python`, `shell`, `powershell`, `cmd` (`cwd`, `timeoutSec` 1–300, default 120).

For longer scripts, write to `<Artifact Directory Path>/scratch/<script>.py` (or OS temp outside repo), then pass `file` + `args`. Return only needed counts/errors. Project filters live in `.agy-kvguard/filters.json`; read `examples/filters.json` or `examples/ctx_trace_summary.py` on demand.

## Indexed retrieval and recovery

Index docs, directories, or URLs once via `ctx_index({path|url, glob?, maxFiles?, label})`, query via `ctx_search({queries, sourceId, limit, offset})`, or expand chunks via `ctx_search({sourceId, ord, contextChunks})`. Batch commands via `ctx_batch({commands, queries})`. After `/compact`, call `ctx_resume({})` (`sessionId` on shared hosts) when needed.

## Cache timer & diagnostics

The inline cache timer near the composer displays live KV-cache TTL countdown and keepalive controls (auto keepalive is enabled by default). `ctx_stats` and `ctx_doctor` return compact JSON diagnostics. Override guards, `cliFilter`, or diff reads in `~/.agy-kvguard/config.json` (env overrides file). Prune old DB rows via `ctx_purge({scope: "stale", olderThanDays: 14, vacuum: true})`. For blocks, filter errors, or cache drops, read `references/error-playbook.md` on demand.
