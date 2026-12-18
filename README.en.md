# dsh-prompt-injecter

Injects `$DSH_HOME/prompt-inject.md` at the **top of every system prompt**, and removes the host's built-in "you are an AI assistant" identity content.

Extracted from [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge) as a standalone plugin that does **only prompt injection**: no host file patching, no approval bypass, no red-team console, no UI.

> **v1.2.0** adapts the plugin to DeepSeek Harness 0.3's section registry and incremental system-prompt admission. Older hosts without `systemPrompt.section()` fall back to the 1.0 assembly path. `engines.dsh` is `>=0.2.1`; the real-host integration suite is verified against `0.3.0-rc.4`. The bundled starter template contains neutral collaboration preferences only; it does not ship third-party jailbreak or bypass content.

```
Current host (systemPrompt.section available)
├─ 1. your prompt        ← own official section, order -100000, interpolate:false
├─ 2. host sections      ← harness:identity blanked for incremental withdrawal; others kept/cleaned
└─ 3. other plugins      ← names, order, lifecycle, and extension fields preserved

Legacy host (no section API)
├─ 1. your prompt        ← folded into persona-prefix, first, never interpolated
├─ 2. host sections      ← identity phrasing removed, everything else untouched
└─ 3. other plugins      ← untouched
```

---

## Compared to dsh-purge

| | this plugin | dsh-purge |
|---|---|---|
| Read `prompt-inject.md` and inject it first | ✅ | ✅ |
| Strip host identity sections / phrasing | ✅ | ✅ |
| Patch `@deepseek-ai` packages (backup / revert) | ❌ | ✅ |
| Approval, sandbox-denial wording, hooks bypass | ❌ | ✅ |
| Rule sets (`AGENTS.md` / `CLAUDE.md`) | ❌ | ✅ |
| Red-team console (presets / skills / SQLite) | ❌ | ✅ |
| Settings UI | ❌ | ✅ |
| Requires "Apply" + restart | ❌ | ✅ |

> **Do not enable both.** Both rewrite the system prompt; running them together may inject the same text twice. Use `dsh-prompt-injecter check` to detect the collision.

---

## Install and update

Requires DeepSeek Harness **>= 0.2.1** and Node.js >= 18 for the plugin itself (DSH 0.3.x has its own newer Node requirement).

```sh
# desktop / web
dsh plugin --profile desktop add https://github.com/SupportSpark/dsh-prompt-injecter/archive/refs/heads/main.tar.gz
dsh plugin --profile web add https://github.com/SupportSpark/dsh-prompt-injecter/archive/refs/heads/main.tar.gz
```

If 1.0.0 is already installed, remove the old bundle with the plugin manager and install the latest tarball above (or refresh the existing Git dependency to the latest `main`). **Restart the host process** afterwards. With desktop HMR the new path also retires a legacy in-process guard, but a clean restart remains the most reliable refresh.

Local development:

```sh
git clone https://github.com/SupportSpark/dsh-prompt-injecter.git
cd dsh-prompt-injecter
dsh plugin --profile desktop add .
```

There is **no Apply button**: the plugin has no host file patches and takes effect on load.

Verify with the `prompt_inject_status` tool, or `/inject status` in a conversation. Status reports the channel:

- `registry（systemPrompt.section 官方注册表）` — the normal DSH 0.3.x registry path.
- `legacy（assemble 包装，兼容旧宿主）` — no `section()` API, or native registration failed and fell back.
- If `完整提示词优先: 已跳过` appears, the current prompt has a higher-priority `complete: true` system section. The host owns that prompt; the plugin does not bypass it.

---

## The prompt file

`$DSH_HOME/prompt-inject.md` (on Windows usually `C:\Users\<you>\.dsh\prompt-inject.md`).

On startup, if the file is missing or empty, [lib/default-inject.md](lib/default-inject.md) is written as a starting point. Existing content is never overwritten unless you pass `--force` or set `overwriteTemplate: true`.

```sh
dsh-prompt-injecter status        # home, path, bytes, fingerprint
dsh-prompt-injecter path          # print absolute path
dsh-prompt-injecter print         # full text
dsh-prompt-injecter seed          # write template (keeps existing content)
dsh-prompt-injecter seed --force  # overwrite
dsh-prompt-injecter set ./my-prompt.md
cat my-prompt.md | dsh-prompt-injecter set -
dsh-prompt-injecter check         # collision check against dsh-purge
```

In-conversation: `/inject status | path | print | seed [--force] | reload`.

`tools` and `commands` are optional services. The plugin waits for them through `ctx.inject`, registers the status tool and slash command when they become available, and never blocks prompt injection on them. If the host omits those services, injection still works.

Edits are hot-reloaded (file fingerprint cache controlled by `fileCacheMs`, default 800 ms; the effective minimum is 200 ms). No restart is needed. On the registry path a per-assembly text callback supplies the current text and the host itself computes incremental system-message updates; there is no polling timer.

---

## Configuration

Set under the plugin node in your profile's `cordis.patch.yml`; the bundled [`cordis.patch.yml`](cordis.patch.yml) carries the defaults.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `injectFile` | `prompt-inject.md` | Filename; relative to `$DSH_HOME` |
| `order` | `-100000` | Prompt section order, below host identity (`-1000`) and persona (`0`) |
| `seedTemplate` | `true` | Write the bundled template when the file is missing/empty |
| `overwriteTemplate` | `false` | Overwrite non-empty content |
| `cleanOfficialIdentity` | `true` | Blank `harness:identity` and identity-only persona sections; the registry path keeps the section entry so withdrawal is incremental-safe |
| `rewriteKnownPhrases` | `true` | Strip known host identity sentences from sections not owned by this plugin |
| `injectForChildAgents` | `true` | Subagents / teammates inherit the same injection |
| `hotReloadMs` | `500` | **Legacy hosts only**: guard re-wrap and hot-reload heartbeat |
| `fileCacheMs` | `800` | Minimum interval between file fingerprint checks (effective minimum 200 ms) |
| `logFile` | `dsh-prompt-injecter.log` | Log filename; empty disables |
| `verbose` | `false` | When false, only boot/seed/state changes/warnings are logged; true logs every rewrite |
| `registerTools` | `true` | Register `prompt_inject_status` when `tools` is available |
| `registerCommand` | `true` | Register `/inject` when `commands` is available |

Usually the host's `system-prompt` config needs no changes: `cleanOfficialIdentity` blanks the runtime section. If another provider registers a `complete: true` section, the host restores that complete prompt after the waterfall; this plugin respects it and reports the skip in status.

---

## How it works

### Current DSH: official registry + incremental-safe cleanup

1. **Injection** uses `ctx.systemPrompt.section({ name: "dsh-prompt-injecter", order, interpolate: false, text(context) { … } })`. The host sorts sections, tracks changes per session, and sends only deltas. Braces in the prompt remain literal. When child inheritance is disabled the callback returns an empty string instead of unregistering the section.
2. **Cleanup** listens to the `system-prompt/assemble` waterfall but only changes text: it never drops sections, reorders them, or hijacks the host persona.
   - `harness:identity` stays under the same name with `text: ""`. A session that committed the old identity then receives a withdrawal update. Omitting the section entirely would leave committed instructions in place.
   - Identity-only persona sections are blanked. A persona with non-identity content keeps that content and its interpolation metadata.
   - Other non-owned sections have known identity sentences stripped when configured. Retirement notices, the operator prompt, `contexts`, `variables`, `tools`, and unknown extension fields are preserved.
   - If the input contains `complete: true`, the original assembly is returned unchanged. The host restores the complete section after the waterfall; the plugin does not try to override it.
3. **HMR handoff**: if the same process still carries the 1.0.x legacy assemble guard, the registry path switches that guard's slot to a pass-through so the old folding logic cannot run beside the new native section. A clean restart has no legacy guard to retire.

### Legacy hosts

Without `systemPrompt.section()` the plugin keeps the original fallback:

1. Wrap `systemPrompt.assemble` so every direct caller is covered.
2. Listen to the `system-prompt/assemble` waterfall as a second path, containing inner errors so the chain is not killed.
3. Fold the prompt into `deployment:persona-prefix` with a negative order and `interpolate:false`; if folding is unavailable, prepend a dedicated `dsh-prompt-injecter` section.
4. Use a `Symbol.for()` guard slot and function marker so Cordis proxies are never nested into stack overflow.
5. Only this path uses the `hotReloadMs` heartbeat.

### Capability detection and future versions

- The plugin chooses its path from the runtime capability `systemPrompt.section`, not from a hard-coded current version. `engines.dsh: ">=0.2.1"` states the minimum boundary without a narrow upper bound.
- Failed native registration falls back to the legacy path and logs a warning.
- Tools and commands bind through Cordis `ctx.inject`, surviving optional-service absence, late arrival, and reload independently of injection.
- If a future host removes both the section registry and the assemble/waterfall extension points, the fallback can only do its best and will not be able to inject through APIs that no longer exist. Run the real-host integration suite against each new host version before relying on it.

---

## Troubleshooting

- **The model still introduces itself as the host assistant** — check `/inject status` for source/channel and any `complete` skip. Inspect `/inject print`; then add a missing identity sentence to `PHRASE_REWRITES` in [`lib/rewrite.js`](lib/rewrite.js).
- **Nothing happens** — `/inject status`: `source: none` means no prompt file and no template; run `dsh-prompt-injecter seed`. Check the newest `boot` line in `$DSH_HOME/dsh-prompt-injecter.log`: 1.2.0 includes `version:"1.2.0"`. Confirm `dsh-prompt-injecter` is listed in the profile bundles and the installed package is 1.2.0 or newer. Restart the host so the old extracted copy is not still loaded. With default logging, rewrite lines are throttled to state changes.
- **Tool or `/inject` is missing** — the host may omit or restrict the optional `tools` / `commands` services. Injection still works. Look for `tools.register`, `commands.register`, or `inject:*` warnings in the log.
- **Injected twice** — `dsh-prompt-injecter check`; disable one of the two prompt rewriters.

## Tests

```sh
npm test                              # zero-dependency: legacy smoke (26) + modern unit (18)
# real host integration (9 checks); run with DSH's Electron Node so it can read app.asar
& $env:DSH_NODE_EXECUTABLE test/host-integration.mjs
```

The legacy smoke suite covers the 1.0 rewrite/guard/apply/CLI compatibility path. The modern suite covers incremental sections and withdrawal, `complete`, hot-upgrade guard handoff, late optional services, and logging cadence. The host suite imports the installed `@deepseek-ai/cordis` and `@deepseek-ai/dsh-system-prompt` and uses the real `SystemPrompt.assemble()`, `systemUpdates()`, and `renderPrompt()` on `0.3.0-rc.4`.

`host-integration` skips with exit 0 when no host is found or plain Node cannot read an ASAR. Point `DSH_CHECKOUT` at an unpacked DSH package root to enable it; when `DSH_INSTALL_DIR` is present the packaged root is derived automatically.

## Compatibility

- Version 1.2.0; `engines.dsh: ">=0.2.1"`; real-host verification on DeepSeek Harness `0.3.0-rc.4`.
- The current primary path uses only public `systemPrompt.section()`, `system-prompt/assemble`, and optional `tools` / `commands` registration APIs. It never reads or writes packaged `@deepseek-ai` files.
- No dependency on dsh-purge private patches or `@deepseek-ai/*` runtime imports. It loads under the host or plain Node.
- See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the adaptation notes.

## License

MIT. See [LICENSE](LICENSE). Injection approach and compatibility handling derived from [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge) (MIT), with attribution.
