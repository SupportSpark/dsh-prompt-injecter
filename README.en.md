# dsh-prompt-injecter

Injects `$DSH_HOME/prompt-inject.md` at the **top of every system prompt**, and strips the host's built-in "you are an AI assistant" identity sections.

Extracted from [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge) as a standalone plugin that does **only prompt injection**: no host file patching, no approval bypass, no red-team console, no UI.

```
Assembled prompt (after this plugin)
├─ ① your prompt        ← folded into persona-prefix, first, never interpolated
├─ ② host sections      ← identity phrasing removed, everything else untouched
└─ ③ other plugins      ← untouched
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

> **Do not enable both.** Both rewrite the system prompt; running them together injects the same text twice. Use `dsh-prompt-injecter check` to detect the collision.

---

## Install

DeepSeek Harness 0.2.x, Node.js ≥ 18.

```sh
# desktop
dsh plugin --profile desktop add https://github.com/SupportSpark/dsh-prompt-injecter/archive/refs/heads/main.tar.gz

# dsh web
dsh plugin --profile web add https://github.com/SupportSpark/dsh-prompt-injecter/archive/refs/heads/main.tar.gz
```

Local development:

```sh
git clone https://github.com/SupportSpark/dsh-prompt-injecter.git
cd dsh-prompt-injecter
dsh plugin --profile desktop add .
```

Restart the host process afterwards. There is **no Apply button**: the plugin has no file patches and takes effect on load.

Verify with the `prompt_inject_status` tool, or `/inject status` in a conversation.

---

## The prompt file

`$DSH_HOME/prompt-inject.md` (on Windows usually `C:\Users\<you>\.dsh\prompt-inject.md`).

On startup, if the file is missing or empty, [lib/default-inject.md](lib/default-inject.md) is written as a starting point. Existing content is never overwritten (unless you pass `--force`).

```sh
dsh-prompt-injecter status        # home, path, bytes, fingerprint
dsh-prompt-injecter print         # full text
dsh-prompt-injecter seed          # write template (keeps existing content)
dsh-prompt-injecter seed --force  # overwrite
dsh-prompt-injecter set ./my-prompt.md
dsh-prompt-injecter check         # collision check against dsh-purge
```

In-conversation: `/inject status | path | print | seed [--force] | reload`.

Edits are hot-reloaded (file fingerprint is checked every `fileCacheMs`, default 800 ms). No restart needed.

---

## Configuration

Set under the plugin node in your profile's `cordis.patch.yml`, or edit the bundled [`cordis.patch.yml`](cordis.patch.yml) and reinstall.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `injectFile` | `prompt-inject.md` | Filename; relative to `$DSH_HOME` |
| `order` | `-100000` | Inject section order |
| `seedTemplate` | `true` | Write the bundled template when the file is missing/empty |
| `overwriteTemplate` | `false` | Overwrite non-empty content |
| `cleanOfficialIdentity` | `true` | Drop `harness:identity`, blank identity-only persona sections |
| `rewriteKnownPhrases` | `true` | Rewrite known host identity sentences |
| `injectForChildAgents` | `true` | Subagents / teammates inherit the same injection |
| `hotReloadMs` | `500` | Guard re-wrap + hot-reload heartbeat |
| `fileCacheMs` | `800` | File mtime check interval |
| `logFile` | `dsh-prompt-injecter.log` | Log filename; empty disables |
| `verbose` | `false` | Verbose logging |
| `registerTools` | `true` | Register `prompt_inject_status` |
| `registerCommand` | `true` | Register `/inject` |

Optional, in the profile patch, to make your prompt the only identity source:

```yaml
- id: system-prompt
  config:
    includeHarnessIdentity: false
    personaPrefix: ""
    personaSuffix: ""
```

`cleanOfficialIdentity` already blanks identity sections at runtime, so this is not required. Keep `personaSuffix` empty on 0.2.1: it only registers `{{provider}}` / `{{model}}`, so a `{{cwd}}` there makes every assemble throw `unknown prompt variable`.

---

## How it works

Two injection paths, each a fallback for the other:

1. **Wrap `systemPrompt.assemble`** — every direct caller (agent loop, subagents, other plugins) goes through it.
2. **Listen to the `system-prompt/assemble` waterfall** — the host's own assembly goes through it.

The rewrite does four things: drop `harness:identity`, blank identity-only persona sections, fold the prompt into the head of `persona-prefix` with a negative order and `interpolate: false`, and — if folding failed — prepend a standalone inject section.

Three pitfalls, all learned in production on dsh-purge:

1. **Cordis creates a new Proxy on every service-method read.** Naive re-wrapping nests proxies until the stack overflows. A `Symbol.for()` slot plus a function marker keeps installation idempotent.
2. **`ctx.effect` cleanup also fires in normal lifecycles** (child scope end, preset switch). Rolling back to the native method there makes injection "stop working mid-task". The disposer is therefore a no-op that only refreshes the slot.
3. **An inner `assemble` throw must not kill the waterfall.** Swallow it and return `{sections:[],contexts:[],tools:[]}`.

The guard is re-wrapped every `hotReloadMs` because preset switches, subagent forks and hot reloads replace the `systemPrompt` proxy object.

---

## Troubleshooting

- **Nothing happens** — `/inject status`: `source: none` means no prompt file and no template; run `dsh-prompt-injecter seed`. Check `$DSH_HOME/dsh-prompt-injecter.log` for `boot` / `seed` lines. Confirm `dsh-prompt-injecter` is listed in the profile's `dsh.profile.bundles` and that the host was restarted.
- **Injected twice** — `dsh-prompt-injecter check`; disable one of the two.
- **Model still introduces itself as the host assistant** — some identity sentence lives in another section. Dump the first two sections of the current system prompt and check for `powered by DeepSeek Harness`.

## Tests

```sh
node test/smoke.mjs            # 26 checks: rewrite / guard / apply / CLI
node test/host-integration.mjs # 6 checks: renders through the real dsh-system-prompt
```

`host-integration` skips (exit 0) when no local DSH install is found; point `DSH_CHECKOUT` at one to enable it.

## License

MIT. Injection approach and compatibility handling derived from [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge) (MIT), with attribution.
