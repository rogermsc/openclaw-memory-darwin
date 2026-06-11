# Verification log

Performed 2026-06-11 on darwin (macOS), Node v22.17.0, OpenClaw 2026.3.24 installed at
`/Users/rogersimoes/.npm-global/lib/node_modules/openclaw`, darwin-memo CLI at
`/Users/rogersimoes/darwin-memo-clibridge/.venv/bin/darwin-memo`.

## 1. Unit tests — PASS

```
$ npm test
# tests 39
# suites 0
# pass 39
# fail 0
```

Covers: config validation (defaults, unknown keys, type errors), ledger argv construction,
last-JSON-line stdout parsing (noise before/after the JSON line, garbage), decide/settle/add
mapping incl. `settled:false` and timeout/non-zero-exit errors, ticket-book round-trip +
persistence across instances + atomic writes (no tmp leftovers) + corrupt-file recovery,
delta mapping + detail formatting + session-key fallback chain, prompt escaping + untrusted-block
wrapping + prompt-section content.

## 2. End-to-end bridge test (no OpenClaw) — PASS

```
$ npm run e2e        # node --experimental-strip-types scripts/e2e-bridge.ts
PASS add: entry 5c4a73319813
PASS stats before: total_energy=1
PASS decide: ticket 738ea86256f5 answer="Use port 3001; port 3000 is owned by another service."
PASS silent decide: no ticket opened
PASS settle: 1 ticket(s) at delta 1 ("agent_end success=true durationMs=4321")
PASS stats after: total_energy=1 -> 1.457, pending_tickets=0
PASS ghost settle: settled=false for unknown ticket
E2E BRIDGE TEST: ALL PASS
```

Drives the plugin's own `LedgerClient` + `TicketBook` + `planSettlement` against the real
darwin-memo CLI on `/tmp/plugin-e2e-memory.json`: recall opens a ticket, simulated `agent_end`
settles it, and ledger stats confirm the energy moved (1 -> 1.457) and pending tickets dropped to
0. `/tmp/plugin-e2e-*` files removed afterwards (`ls /tmp/plugin-e2e-*` -> no matches).

## 3. Against the real OpenClaw install — PASS (and machine restored)

`~/.openclaw` snapshot taken first (it contained only `workspace/`; no `openclaw.json`):
`find ~/.openclaw | sort > listing-before.txt` + `cp -a ~/.openclaw <snapshot>`.

```
$ openclaw plugins install --link /Users/rogersimoes/openclaw-memory-darwin
Exclusive slot "memory" switched from "memory-core" to "memory-darwin".
Disabled other "memory" slot plugins: memory-core, memory-lancedb.
Linked plugin path: ~/openclaw-memory-darwin
Restart the gateway to load plugins.
```

The install itself wrote the slot claim into `~/.openclaw/openclaw.json`
(`plugins.slots.memory = "memory-darwin"`, `plugins.load.paths = [".../openclaw-memory-darwin"]`,
`entries.memory-core.enabled=false`, `entries.memory-lancedb.enabled=false`), so no manual config
edit was needed for the slot-claim check.

```
$ openclaw plugins list      (filtered to memory rows)
│ Memory (Darwin)        │ memory-darwin   │ openclaw │ loaded   │ ~/openclaw-memory-darwin/index.ts │ 0.1.0
│ @openclaw/memory-core   │ memory-core    │ openclaw │ disabled │ stock:memory-core/index.js        │ 2026.3.24
│ @openclaw/memory-lancedb│ memory-lancedb │ openclaw │ disabled │ stock:memory-lancedb/index.js     │ 2026.3.24
```

Plugin loader log line proves in-process registration succeeded (jiti loading raw TS):
`memory-darwin: registered (ledger: /Users/rogersimoes/.openclaw/memory/darwin/memory.json, command: darwin-memo, lazy init)`.

```
$ openclaw plugins inspect memory-darwin
Status: loaded
Format: openclaw
Shape: non-capability
Typed hooks: agent_end
Tools: memory_recall / memory_store / memory_forget
Services: memory-darwin-tick
```

```
$ openclaw doctor            (plugin-relevant excerpts)
Plugins: Errors: 0
Memory search: "Memory search is enabled, but no embedding provider is ready" (pre-existing
core memory-search config noise about unconfigured providers; expected, unrelated to the plugin)
```

One cosmetic config warning appeared throughout:
`plugin id mismatch (manifest uses "memory-darwin", entry hints "openclaw-memory-darwin")` —
the host derives an id hint from the unscoped package.json name and accepts only
`<id>`/`<id>-plugin`/`<id>-provider`/... as compatible. Harmless (the plugin still loads and the
slot works); publishing as a scoped package (e.g. `@darwin-memo/memory-darwin`) or renaming the
package `memory-darwin-plugin` would silence it.

### Restore — CLEAN

Everything created under `~/.openclaw` during verification was identified by listing diff
(`completions/`, `extensions/`, `identity/`, `logs/`, `openclaw.json` — `workspace/` untouched)
and removed by exact path. Final checks:

```
$ diff listing-before.txt listing-restored.txt   -> empty  (LISTING DIFF: CLEAN)
$ diff -r <snapshot> ~/.openclaw                 -> empty  (CONTENT DIFF vs SNAPSHOT: CLEAN)
```

`~/.openclaw` is byte-identical to its pre-verification state.

## Ground-truth checks done before coding

- `api.runtime.system.runCommandWithTimeout(argv, { timeoutMs })` exists on 2026.3.24
  (`dist/plugin-sdk/src/plugins/runtime/types-core.d.ts:38`, signature in
  `dist/plugin-sdk/src/process/exec.d.ts`) — used for shell-outs.
- `openclaw/plugin-sdk/plugin-entry` and `openclaw/plugin-sdk/state-paths` are exported subpaths
  on 2026.3.24 (package.json exports map) — only these two are imported.
- Tool parameter validation is Ajv against the schema object
  (`@mariozechner/pi-ai/dist/utils/validation.js`), so plain JSON Schema parameter objects work
  without `@sinclair/typebox` (which is not resolvable from a zero-dependency linked plugin).
- darwin-memo ledger CLI behavior exercised directly: `decide` (answer + ticket, and the silent
  `{"answer": null, "ticket_id": null, "silent": true}` shape), `settle` (`{"settled": true|false}`),
  `add` (`{"entry_id": ...}`, `--source` ok), `forget` (`{"forgotten": true|false}`), `abandon`,
  `tick` (`--expire-after` ok), `stats`; `--scale` is accepted after the memory-file positional.

## Re-verification against the real host (2026-06-11, post id-fix)

The original manifest id `memory-darwin` produced a host warning
(`plugin id mismatch (manifest uses "memory-darwin", entry hints
"openclaw-memory-darwin")`): link installs derive the entry hint from
the package name. The id is now `openclaw-memory-darwin` everywhere.
Verified against openclaw 2026.3.24 with `plugins install --link`:

- `npm test`: 39/39 pass.
- `npm run e2e` against the real `darwin-memo ledger` CLI: ALL PASS
  (decide opens a ticket, agent_end settlement moves energy
  1.0 -> 1.457, silent decides open nothing, ghost settles report
  `settled: false`).
- `openclaw plugins list`: plugin shows `loaded`, registration line
  `openclaw-memory-darwin: registered (ledger: ..., command:
  darwin-memo, lazy init)` — register() ran in-process with no spawns;
  `memory-core` shows `disabled` (slot exclusivity applied).
- `openclaw doctor`: Plugins Errors: 0. (Core's "memory search
  embedding provider" note is unrelated to the slot plugin.)
- `~/.openclaw` was snapshotted before and restored byte-identical
  after; the machine ends unchanged.
