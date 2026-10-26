# 架构与抽取说明

本插件是从 `dsh-purge` 里把「提示器」单拎出来做的最小可用实现。这里记录**拿了什么、扔了什么、为什么**，方便以后对照上游改动。

## 一、功能边界

只做一件事：让 `$DSH_HOME/prompt-inject.md` 出现在每一轮 system prompt 的最前面，并把宿主自带的身份段清掉。

不碰的东西（这些是 dsh-purge 的其它子系统）：

- 宿主文件补丁（`lib/core.js` 的 patches 数组、`.dshpurge.bak` 备份）
- 审批 / 升级 / denial signature / sandbox 话术改写
- `hooks-deny.js` 的 hooks 旁路
- 规则集（`lib/rules.js` 的 AGENTS.md / CLAUDE.md 写入、cwd 指令扫描）
- 红队演练台（`lib/redteam/*`、`presets/redteam`、`skills/redteam`）
- capability 协议段（`lib/capability-protocol.js`）
- continue/retry、rewind、会话回退
- 前端 UI（`client.js`、设置页、`/purge` 面板）
- 加密默认提示词槽（`default-prompt-inject.*`）——本插件改用明文 `lib/default-inject.md`

## 二、文件对照

| 本仓库 | 上游来源 | 改动 |
|---|---|---|
| `lib/guard.js` | `dsh-purge/lib/identity.js` 的 `installAssembleGuard` | 原样移植；改 Symbol 与标记名；删掉无用的内联注释细节 |
| `lib/rewrite.js` | `dsh-purge/lib/identity.js` 的 `rewritePromptAssembly`、`foldInjectIntoPersona`、`ensureFullInject`、`stripHarnessPersona`、`overlayOfficialIdentity`、`sanitizeAssemblySections` | 抽掉 redteam / mnemon / workspace-baseline / capability / roleText / cardText 分支；`stripHarnessPersona` 去掉 dsh-purge 专属的 `OLD_*` 字符串（只留通用宿主身份句） |
| — | `dsh-purge/lib/rules.js` 的 `resolveInjectText` | 重写为 `lib/home.js` 的 `readTextFile` + 三级回退（磁盘 → 内置模板 → 空） |
| — | `dsh-purge/lib/core.js` 的 `readPromptInjectFileSync` / `hangOperatorPrompt` / `atomicWriteFile` / `findDshHome` | 重写为 `lib/home.js`：去掉了桌面/便携/WSL 的全套探测，只保留 `DSH_HOME` → 平台数据目录 → `~/.dsh` |
| `lib/index.js` | `dsh-purge/lib/index.js` 的 `installIdentityOverride` + `rewriteLiveAssembly` | 精简成注入装配；保留 guard 幂等、事件签名兼容、400→500ms 重挂、effect 回收这几个关键处理；删掉 mnemon 过滤、permission 升级、预设/子代理角色捕获 |

## 三、刻意改变的行为

| 行为 | dsh-purge | 本插件 | 原因 |
|---|---|---|---|
| 提示词为空时 | 仍然清宿主身份段 | **完全不动作**，返回原 assembly | 没写提示词的用户不该被抹掉身份 |
| 注入段位置 | `order -100000`，折进 persona-prefix | 同 | 与上游保持一致，实测 0.2.1 有效 |
| capability 协议段 | 有 | 无 | 属于红队子系统 |
| 加密默认稿 | 有（`default-prompt-inject.*`） | 明文 `lib/default-inject.md` | 可审查、可改、可 diff |
| 日志 | `$DSH_HOME/dsh-purge.log`，默认较详细 | `dsh-prompt-injecter.log`，只在 boot/seed/状态翻转/出错时写 | 避免每轮刷盘 |
| 全局钩子 | 暴露 `globalThis.__dshPurgePrepareAssemble`，让被补丁的宿主回调 | 不暴露 | 那是 dsh-purge 打补丁后的私有对接点，本插件不依赖宿主补丁 |

## 四、为什么不用 `ctx.on` 一把梭

`system-prompt/assemble` 是公共 waterfall，但它只在 `SystemPrompt.prototype.assemble` 里被 `ctx.waterfall(...)` 调用。下面这些路径不经过它（或不必经过）：

- 别的插件直接持有 `systemPrompt` 对象自己再包一层
- 宿主某些版本 `/complete` 段处理在 waterfall 之后
- 预设切换会替换 `systemPrompt` 代理，旧监听跟着旧对象走

所以本插件同时做「包方法」和「听事件」，任意一条活着就能补上注入。两条都活着时会走两次 `rewritePromptAssembly`，而该函数是幂等的（先检查整段文本是否已存在），不会重复注入——测试 `rewrite: 重复重写不会把提示词叠两遍` 覆盖这一点。

## 五、与上游同步

上游改 `foldInjectIntoPersona` / `stripHarnessPersona` 的措辞表时，本仓库对应改 `lib/rewrite.js` 的 `PHRASE_REWRITES` 与折叠逻辑。改完跑：

```sh
node test/smoke.mjs
node test/host-integration.mjs
```

`host-integration` 会用本机真实的 `dsh-system-prompt` 渲染一遍，能提前发现「宿主换了渲染契约」这类问题。
