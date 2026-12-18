# dsh-prompt-injecter · 提示器

把 `$DSH_HOME/prompt-inject.md` 注入到**每一轮 system prompt 的最前面**，并清掉宿主自带的「你是 AI 助手」类身份段。

从 [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge) 里抽出来的独立插件：**只做提示词注入**。不补丁宿主文件、不改审批策略、不带红队台、不带前端界面。

> **v1.2.0**：适配 DeepSeek Harness 0.3 的新版章节注册表与增量 system prompt；旧宿主自动回退到 1.0 的组装方式。`engines.dsh` 为 `>=0.2.1`，当前在 `0.3.0-rc.4` 上完成真实宿主联调。内置模板为中性协作偏好，不包含第三方越狱或绕过内容。

```
当前宿主（有 systemPrompt.section）：
├─ ① 你的提示词            ← 独立官方 section，order -100000，interpolate:false
├─ ② 宿主剩余段            ← harness:identity 置空撤回；其余原样/按配置清洗
└─ ③ 其它插件段            ← 保留名称、顺序、生命周期与扩展字段

旧宿主（无 section，兼容回退）：
├─ ① 你的提示词            ← 折进 persona-prefix，排最前，不参与插值
├─ ② 宿主剩余段            ← 身份话术已清掉，其余原样
└─ ③ 其它插件段            ← 不动
```

---

## 和 dsh-purge 的关系

| 你关心的 | 本插件 | dsh-purge |
|---|---|---|
| 读 `prompt-inject.md` 并注入到最前 | ✅ | ✅ |
| 清掉宿主身份段 / 身份话术 | ✅ | ✅ |
| 改 `@deepseek-ai` 包文件（补丁 / 备份 / 回滚） | ❌ | ✅ |
| 审批、沙箱拒绝话术、hooks 旁路 | ❌ | ✅ |
| 规则集（写 AGENTS.md / CLAUDE.md） | ❌ | ✅ |
| 红队演练台（预设 / 技能 / SQLite 事实库） | ❌ | ✅ |
| 设置页 UI | ❌ | ✅ |
| 装完要「应用」并重启 | ❌ 不需要 | ✅ 需要 |

抽取来源：`dsh-purge` 的 `lib/identity.js`（组装重写 + assemble guard）、`lib/rules.js` 的 `resolveInjectText`、`lib/core.js` 的提示词文件读写。详细对照见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

> **不要和 dsh-purge 一起开。** 两者都会改写 system prompt，同时启用可能把同一份提示词注入两遍。用 `dsh-prompt-injecter check` 可以查有没有撞车。

---

## 安装与更新

要求 DeepSeek Harness **≥ 0.2.1**、Node.js ≥ 18（DSH 0.3.x 自身要求更新的 Node，以宿主安装要求为准）。

### 桌面端 / Web

```sh
dsh plugin --profile desktop add https://github.com/SupportSpark/dsh-prompt-injecter/archive/refs/heads/main.tar.gz
dsh plugin --profile web add https://github.com/SupportSpark/dsh-prompt-injecter/archive/refs/heads/main.tar.gz
```

已装过 1.0.0 时，用插件管理器先移除旧 bundle，再重新安装上面的 tarball；也可以等宿主重启后让已有的 Git 依赖更新到最新 `main`。装完**重启宿主进程**最稳妥（桌面端退出托盘再打开；Web 关掉 `dsh web` 再开）。桌面端支持 HMR 时会在旧 guard 基础上切换为官方注册表，但完整刷新仍以重启为准。

### 本地开发

```sh
git clone https://github.com/SupportSpark/dsh-prompt-injecter.git
cd dsh-prompt-injecter
dsh plugin --profile desktop add .
```

**不需要点「应用」**：本插件没有文件补丁，装完即生效。

### 装上了没有

新开一轮对话，让助手调用 `prompt_inject_status`，或在对话里发 `/inject status`。状态里会显示当前通道：

- `registry（systemPrompt.section 官方注册表）`：DSH 0.3.x 主路径。
- `legacy（assemble 包装，兼容旧宿主）`：没有 `section()` 的旧宿主，或注册失败时的回退。
- 若出现 `完整提示词优先: 已跳过`，说明当前会话有更高优先级的 `complete` 系统提示词，宿主会忽略插件章节；插件不会绕过宿主。

---

## 提示词文件

默认路径 `$DSH_HOME/prompt-inject.md`（Windows 通常是 `C:\Users\<你>\.dsh\prompt-inject.md`）。

插件启动时如果文件不存在或为空，会把 [lib/default-inject.md](lib/default-inject.md) 写进去作为起点。**你改过的正文不会被覆盖**（除非显式 `--force`）。

### 命令行

```sh
dsh-prompt-injecter status        # 主目录、文件路径、字节数、指纹
dsh-prompt-injecter path          # 打印文件路径
dsh-prompt-injecter print         # 打印全文
dsh-prompt-injecter seed          # 写模板（不覆盖已有正文）
dsh-prompt-injecter seed --force  # 覆盖
dsh-prompt-injecter set ./my-prompt.md
cat my-prompt.md | dsh-prompt-injecter set -
dsh-prompt-injecter check         # 检查是否和 dsh-purge 撞车
```

### 对话内命令

| 命令 | 作用 |
|---|---|
| `/inject status` | 当前来源、通道、字节数、注入轮次、完整提示词跳过次数 |
| `/inject path` | 提示词文件路径 |
| `/inject print` | 正文前 2000 字 |
| `/inject seed [--force]` | 写入内置模板 |
| `/inject reload` | 丢弃缓存，下一轮重新读盘 |

`tools` / `commands` 是可选服务：插件用 `ctx.inject` 等它们出现后再注册，不阻塞注入主路径；两者晚到或重载也能挂上。

### 助手工具

`prompt_inject_status` —— 返回同 `/inject status` 的状态文本。

### 热更新

改完文件**不用重启**。文件指纹缓存默认 `fileCacheMs: 800`，变了下一轮就用新内容。在注册表模式下由 `systemPrompt.section()` 的每轮文本回调读取，宿主自己比较章节差异并发送增量系统消息；没有轮询定时器。

---

## 配置

写在 profile 的 `cordis.patch.yml` 的插件节点下（与 bundle 自带节点合并）；本仓库的 [`cordis.patch.yml`](cordis.patch.yml) 是默认值。

| 配置项 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。`false` 时插件完全不动作 |
| `injectFile` | `prompt-inject.md` | 文件名；相对路径按 `$DSH_HOME` 解析 |
| `order` | `-100000` | 注入章节的 order；小于宿主 identity 的 `-1000` 与 persona 的 `0` |
| `seedTemplate` | `true` | 文件不存在/为空时写内置模板 |
| `overwriteTemplate` | `false` | 连非空正文也覆盖（危险） |
| `cleanOfficialIdentity` | `true` | 将 `harness:identity` 与纯身份 persona 章节置空（新版保留章节条目以支持增量撤回） |
| `rewriteKnownPhrases` | `true` | 按内置措辞表清洗非本插件的章节文本 |
| `injectForChildAgents` | `true` | 子代理 / 团队成员是否继承同一份注入 |
| `hotReloadMs` | `500` | **仅旧宿主**：guard 重挂与热载心跳 |
| `fileCacheMs` | `800` | 文件指纹检查的最小间隔（最小实际值 200ms） |
| `logFile` | `dsh-prompt-injecter.log` | 日志文件名；留空关闭 |
| `verbose` | `false` | `false` 时只在启动/seed/状态变化/出错时写；`true` 时每轮 rewrite 都写 |
| `registerTools` | `true` | 注册 `prompt_inject_status`（等 `tools` 服务可用） |
| `registerCommand` | `true` | 注册 `/inject`（等 `commands` 服务可用） |

通常不需要改宿主的 `system-prompt` 配置：`cleanOfficialIdentity` 会在运行时把 `harness:identity` 置空。若部署方主动设置 `complete: true` 的章节，宿主拥有最终优先权，插件尊重该语义并在状态里标出跳过。

---

## 原理

### 1. 新版 DSH：官方章节注册表 + 增量安全清理

1. **注入**：调用 `ctx.systemPrompt.section({ name: "dsh-prompt-injecter", order, interpolate: false, text(context) { … } })`。宿主按 order 排序、按会话累计并只发送变化章节。提示词正文里的 `{{...}}` 是字面量；子代理关闭继承时返回空串，而不是卸载章节。
2. **清理**：监听 `system-prompt/assemble` waterfall，但**只改文本、不删章节、不重排、不劫持宿主 persona**。
   - `harness:identity` → 同名条目保留，`text: ""`。对于曾经提交过旧身份文的会话，宿主据此产生撤回更新；旧版直接省略章节会让已提交内容继续残留。
   - 只剩身份话术的 persona → 置空。非纯身份的 persona 保留其余内容/插值元数据。
   - 其它非本插件章节按配置剥离已知身份句；`retire` 通知、操作者正文、`contexts`、`variables`、`tools` 以及未知扩展字段不动。
   - 输入里有 `complete: true` 时直接返回原 assembly；宿主在 waterfall 之后恢复完整章节，插件不尝试绕过。
3. **HMR 退场**：若当前进程仍残留 1.0.x 装在 `assemble` 上的旧 guard，新路径会将其槽位切换为直通，避免旧逻辑继续折叠提示词。重启进程后不存在该遗留物。

### 2. 旧宿主：保留 1.0 的兜底路径

没有 `systemPrompt.section()` 时继续用旧方案：

1. 包住 `systemPrompt.assemble`，任何直接调用都能补上注入。
2. 监听 `system-prompt/assemble` waterfall 作为兜底，并吞掉内层异常，避免整条瀑布挂掉。
3. 将提示词折入 `deployment:persona-prefix`（order 负数、`interpolate:false`），失败时独立补 `dsh-prompt-injecter` 段。
4. Cordis 每次读服务方法可能新建 Proxy，用 `Symbol.for()` 槽位与函数标记保证重复包装幂等；生命周期 disposer 保留旧宿主兼容语义。
5. 只有这条旧路径使用 `hotReloadMs` 定时重挂。

### 3. 能力探测与未来版本

- 以运行时是否存在 `systemPrompt.section` 能力选路，不在代码里硬编码当前版本号；`engines.dsh: ">=0.2.1"` 只声明最低兼容边界，不设窄上界。
- `systemPrompt.section()` 注册失败会自动回退旧路径并记 `warn`。
- 工具与命令使用 Cordis 官方 `ctx.inject` 延迟绑定，不因可选服务晚到/缺席/重载而影响注入。
- 如果未来宿主同时移除章节注册与 assemble/waterfall 扩展点，插件会尽力保留旧回退且不会破坏宿主；这种尚不存在的 API 无法预先实测，升级后请先跑真实宿主集成测试。

---

## 排查

**注入了但模型还自称助手？**
先在 `/inject status` 确认来源与通道；若显示 `完整提示词优先: 已跳过`，检查是否有其他插件注册了 `complete: true` 章节。否则用 `/inject print` 确认正文，再把当轮未清洗的身份句补进 `lib/rewrite.js` 的 `PHRASE_REWRITES`。

**完全没生效？**

1. `/inject status` 看 `当前来源`：`none` 表示文件不存在且模板缺失，跑 `dsh-prompt-injecter seed`。
2. 看 `$DSH_HOME/dsh-prompt-injecter.log` 最新 `boot` 行：1.2.0 会带 `version:"1.2.0"` 与配置；默认日志不会逐轮刷 rewrite。
3. 确认 profile 的 `dsh.profile.bundles` 里有 `dsh-prompt-injecter`，并且插件管理器里版本为 `1.2.0` 或更高。
4. 确认宿主进程重启过，避免仍加载 profile 下旧副本。
5. 确认没有和 dsh-purge 同时启用。
6. 若旧式升级后行为仍像 1.0，重启宿主清除旧进程缓存。

**工具或 `/inject` 不见了？**
新版会在 `tools` / `commands` 服务出现时注册；若宿主裁剪了这些服务，注入仍然有效，只是控制面不可用。失败细节看日志中的 `tools.register` / `commands.register` / `inject:*` warn。

---

## 测试

```sh
npm test                              # 零依赖：旧版 smoke 26 项 + 新版 modern 18 项
# 真实宿主集成（9 项；PowerShell，使用 DSH 自带的 Electron Node 读取 app.asar）
& $env:DSH_NODE_EXECUTABLE test/host-integration.mjs
```

旧版 smoke 覆盖 1.0 的 rewrite / guard / apply / CLI 兼容路径；modern 覆盖增量章节、撤回、complete、热升级退场、延迟可选服务与日志节奏；host-integration 直接加载已安装的 `@deepseek-ai/cordis` 与 `@deepseek-ai/dsh-system-prompt`，用真实 `SystemPrompt.assemble()`、`systemUpdates()` 与 `renderPrompt()` 验证 `0.3.0-rc.4`。

`host-integration` 在找不到 DSH 或普通 Node 读不到 ASAR 时自动 skip（退出码 0）。可用 `DSH_CHECKOUT` 指定解包后的 DSH 包根目录；`DSH_INSTALL_DIR` 存在时会自动推导。

---

## 适配

- 版本：1.2.0；`engines.dsh: ">=0.2.1"`；当前真实宿主验证：DeepSeek Harness `0.3.0-rc.4`。
- 当前主路径只依赖公开的 `systemPrompt.section()`、`system-prompt/assemble` 与可选 `tools` / `commands` 注册接口，不读写任何 `@deepseek-ai` 包文件。
- 不依赖 dsh-purge 私有补丁或 `@deepseek-ai/*` 运行时 import，宿主自带或独立 Node 均可加载。
- 兼容性说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## License

MIT。见 [LICENSE](LICENSE)。

提示词的实现思路与若干兼容性处理来自 [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge)（MIT），在此署名。
