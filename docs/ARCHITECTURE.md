# 架构与适配说明

本插件从 `dsh-purge` 把「提示器」单拎出来做独立轻量实现。1.0.0 面向 DSH 0.2.x 的整套提示词替换；1.2.0 优先接 DSH 0.3 的官方章节注册表，并保留无 `section()` 宿主的旧路径。1.2.0 在 1.1.0 兼容层之上完成 DSH `0.3.0-rc.4` 验证、刷新元数据，并把内置起点模板改为中性协作偏好；不内置上游 `dsh-purge` 的第三方越狱提示词。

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

## 二、1.2.0 为什么需要改

对照运行中的 DSH `0.3.0-rc.4` 源码与安装的升级指南，旧实现有三类风险：

1. **system prompt 已成为增量来源，而不是每轮整段替换。** `@deepseek-ai/dsh-system-prompt` 的 `section()` 注册章节，`assemble()` 在 waterfall 后按 order 排序并比较已提交状态，`systemUpdates()` 只输出新增/替换/撤回。指南 `v0.2.2-rc.5/system-prompt-integrations` 明确：省略一个已经提交的章节表示「保持不变」，只有返回同名空文本才撤回。
2. **旧版直接删掉 `harness:identity` 的做法不再完备。** 对升级前已提交过该身份的会话，删章节会被当成省略，旧身份文继续残留；旧插件折叠进 `deployment:persona-prefix` 的文本也不再应该劫持宿主 persona 来源。新路径保留同名 `harness:identity` 并置空，用独立章节携带操作者提示词。
3. **宿主在 waterfall 后强制恢复 `complete: true` 章节。** 再包一层 `assemble` 与其对抗会违反公开契约。新路径不包装 `assemble`，遇到 complete 直接尊重宿主并记录跳过。

另外两个实际缺陷：

- 1.0.0 仅在 `apply` 当下 `ctx.get("tools")` / `ctx.get("commands")`；可选服务晚于插件出现时会永久漏注册。当前运行日志只有 boot/seed/rewrite、工具清单里没有 `prompt_inject_status`。1.2.0 用 `ctx.inject([service], callback)` 延迟绑定。
- 1.0.0 的日志 `quiet` 在 seed 后被永久置 false，默认配置下每轮 rewrite 都写盘（已增长到数十万字节）。1.2.0 默认仅状态变化时记一次，`verbose:true` 才逐轮写。

## 三、1.2.0 运行时结构

| 模块 | 职责 |
|---|---|
| `lib/home.js` | 不变：DSH_HOME 探测、提示词文件读写、原子 seed、模板回退 |
| `lib/guard.js` | 保留旧版 `installAssembleGuard`；新增 `findAssembleGuardSlot` / `neutralizeLegacyGuard`，用于 HMR 时把旧进程残留的 rewrite 槽位改直通 |
| `lib/rewrite.js` | `rewritePromptAssembly` 保留给旧宿主；新增纯函数 `rewritePromptIncremental` 给注册表宿主 |
| `lib/index.js` | 探测 `systemPrompt.section` → 官方注册 + 增量 waterfall；否则旧 guard + waterfall + 心跳；`ctx.inject` 延迟注册控制面；按能力报告状态 |
| `bin/dsh-prompt-injecter.js` | 不变：不启动 DSH 的文件/状态/seed/碰撞检查 CLI |

### 注册表路径（当前 DSH）

```
ctx.systemPrompt.section({
  name: "dsh-prompt-injecter",
  order: -100000,              // 低于 harness:identity(-1000)、persona(0)
  interpolate: false,          // 操作者正文里的 {{...}} 不插值
  text(context) { … }          // 每轮读 store；子代理禁用继承时返回 ""
})
```

热更新不需要重新注册：`assemble()` 每个拟议 step 调用文本回调，宿主自己比较并产生 system/message 增量。插件在注册表路径不创建 interval，也不改 `prompt.assemble`。

`system-prompt/assemble` 的监听器等 `next()` 拿到当前完整 presentation 后调用 `rewritePromptIncremental`：

- 不删除任何章节、不改名、不改 order、不新增注入段（注入是注册表的职责）。
- `harness:identity` 保留，文本置 `""`。
- 仅身份话术的 persona 置 `""`；非身份 persona 或第三方段按配置剥离已知句。
- `retire: true` 的退役通知、本插件章节原样保留。
- `complete: true` 时整个 presentation 原样返回。
- 返回 `{...assembled, sections}`，保留 `contexts` / `variables`（以及未来未知字段）。没有实际文本变化时返回原引用。

在真实 `SystemPrompt` 上，测试验证了旧会话已提交 identity 时会生成 `The earlier instructions from harness:identity no longer apply.`，且子代理关闭继承时插件章节被宿主记为 active-empty 并产生撤回通知。

### 旧宿主回退

没有 `systemPrompt.section`，或调用它抛错时：

- 安装/复用 `Symbol.for("dsh-prompt-injecter.assembleGuard")` 方法包装。Cordis Proxy 重复包装会被函数标记拦住。
- 监听 waterfall；内层抛错回空壳，rewrite 抛错回原 assembly。
- `rewritePromptAssembly` 沿用 1.0.0 行为：折进 persona-prefix、identity 删段、空提示词完全不动作、重复重写幂等。
- 只有这条路径启动 `hotReloadMs` 心跳重挂，因为旧宿主的代理对象可能随预设/子代理切换。

### 热升级退场

1.0.x 的 guard 故意把 disposer 做成 no-op，避免宿主正常生命周期把注入回滚；因此从旧版 HMR 到新版时，旧包装壳可能仍挂在当前进程的方法访问器上。注册表路径成功前先调用 `neutralizeLegacyGuard`，把旧槽位里的 `rewrite` 换成 `assembled => assembled`。壳仍幂等存在，但不再执行旧折叠。真正重启后无残留。

### 控制面

- `prompt_inject_status` 工具：`tools.register` 注册标准 ToolDefinition（raw JSON Schema 参数/输出 + render）。服务出现才调用，服务重载随 `ctx.inject` 子作用域回收重建；可选服务缺失不影响注入。
- `/inject` 命令：同样延迟绑定到 `commands`。status 显示版本、通道、来源、字节、清理开关、注入轮次、complete 跳过次数、最近错误/正文开头。

## 四、版本策略

`package.json`：

```json
"engines": { "node": ">=18", "dsh": ">=0.2.1" }
```

- DSH 的兼容判断实际使用 `semver.satisfies(..., { includePrerelease: true })`，因此 `>=0.2.1` 同时接受 `0.3.0-rc.4` 与后续稳定/预发布/更高主版本；不设窄上界是为了不因版本号机械拒绝，而不是承诺未来 API 永不变化。
- 兼容路径取决于运行时能力探测，不靠解析版本字符串。当前真实宿主验证为 `0.3.0-rc.4`；旧路径保留 1.0.0 的行为与单测，并未在上古真实安装上重新跑。
- `dshTarget` 仅作人类可读的目标标记，更新为 `0.3.0-rc.4`；真正的兼容入口是 `engines.dsh`。
- DSH rc.4 的 `SystemPrompt.section/assemble/systemUpdates`、`ToolsService.register`、`CommandRuntime.register` 与 `assembleContextFor` 形状经核对未变；真实宿主测试直接加载该版本并通过。`dsh-purge v1.8.13` 的默认提示词包含有害越狱指令，明确不纳入本插件或默认模板。
- 没有新增任何 `@deepseek-ai/*` 运行时 import 或依赖；只把宿主接口当鸭子类型调用。

## 五、测试布局

- `test/smoke.mjs`：保留原 26 项，确保旧路径/CLI 不回归。
- `test/modern.mjs`：18 项零依赖单测。用模拟注册表 + waterfall 验证增量纯函数、撤回文本、complete、旧 guard 退场、可选服务晚到与失败、日志节奏、热更新、子 agent 开关。
- `test/host-integration.mjs`：9 项真实宿主集成。通过 `DSH_NODE_EXECUTABLE`（Electron Node 可读 app.asar）导入运行中的 Cordis/SystemPrompt/renderPrompt，不启动第二个服务或 GUI。覆盖注册表通道、真实渲染与插值、增量撤回 `systemUpdates()`、complete、热更新、子代理。

修改注入/清理规则后的最低验证集：

```sh
npm test
& $env:DSH_NODE_EXECUTABLE test/host-integration.mjs
```

## 六、历史：1.0.0 从 dsh-purge 抽取的对照

| 本仓库 | 上游来源 | 改动 |
|---|---|---|
| `lib/guard.js` | `dsh-purge/lib/identity.js` 的 `installAssembleGuard` | 原样移植；改 Symbol 与标记名 |
| `lib/rewrite.js` | `dsh-purge/lib/identity.js` 的组装重写函数 | 抽掉 redteam / mnemon / capability 等分支，只留提示注入与身份清洗 |
| `lib/home.js` | `dsh-purge/lib/rules.js` + `lib/core.js` | 重写为磁盘 → 内置模板 → 空的三级回退及原子写 |
| `lib/index.js` | `dsh-purge/lib/index.js` 的装配覆盖 | 精简成注入装配，去掉审批/角色/红队子系统 |

1.0.0 刻意保留的行为：提示词为空完全不动作；默认稿明文可审计；日志只由插件自己写；不暴露供宿主补丁回调的全局函数。
