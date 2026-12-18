# dsh-prompt-injecter · 提示器

把 `$DSH_HOME/prompt-inject.md` 注入到**每一轮 system prompt 的最前面**，并把宿主自带的「你是一个 AI 助手」类身份段清掉。

从 [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge) 里抽出来的独立插件：**只做提示词注入**。不补丁宿主文件、不改审批策略、不带红队台、不带前端界面。

```
组装结果（本插件处理后）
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

> **不要两个一起开。** 两者都会改写 system prompt，同时启用会把同一份提示词注入两遍。用 `dsh-prompt-injecter check` 可以查有没有撞车。

---

## 安装

需要 DeepSeek Harness 0.2.x 与 Node.js ≥ 18。

### 桌面端

```sh
dsh plugin --profile desktop add https://github.com/SupportSpark/dsh-prompt-injecter/archive/refs/heads/main.tar.gz
```

### Web（`dsh web`）

```sh
dsh plugin --profile web add https://github.com/SupportSpark/dsh-prompt-injecter/archive/refs/heads/main.tar.gz
```

### 本地开发

```sh
git clone https://github.com/SupportSpark/dsh-prompt-injecter.git
cd dsh-prompt-injecter
dsh plugin --profile desktop add .
```

装完**重启宿主进程**（桌面端退出托盘再打开；Web 关掉 `dsh web` 再开）。插件在进程启动时 `apply`，之后每轮组装都会走注入。

**不需要点「应用」**：本插件没有文件补丁，装完即生效。

### 装上了没有

新开一轮对话，问模型「你的提示词第一段是什么」，或者：

- 让助手调用 `prompt_inject_status`
- 在对话里发 `/inject status`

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
| `/inject status` | 当前来源、字节数、注入轮次、guard 挂载次数 |
| `/inject path` | 提示词文件路径 |
| `/inject print` | 正文前 2000 字 |
| `/inject seed [--force]` | 写入内置模板 |
| `/inject reload` | 丢弃缓存，下一轮重新读盘 |

### 助手工具

`prompt_inject_status` —— 返回同 `/inject status` 的状态文本。适合让 AI 自己确认注入有没有生效。

### 热更新

改完文件**不用重启**。插件每 `fileCacheMs`（默认 800ms）看一次文件指纹，变了下一轮就用新内容。

---

## 配置

写在 profile 的 `cordis.patch.yml` 里的插件节点下，或直接改 [`cordis.patch.yml`](cordis.patch.yml) 后重装。

| 配置项 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。`false` 时插件完全不动作 |
| `injectFile` | `prompt-inject.md` | 文件名；相对路径按 `$DSH_HOME` 解析 |
| `order` | `-100000` | 注入段 order。小于宿主 persona-prefix 的任意正数即可 |
| `seedTemplate` | `true` | 文件不存在/为空时写内置模板 |
| `overwriteTemplate` | `false` | 连非空正文也覆盖（危险） |
| `cleanOfficialIdentity` | `true` | 删 `harness:identity`、清空只剩身份话术的 persona 段 |
| `rewriteKnownPhrases` | `true` | 按内置措辞表改写宿主身份句 |
| `injectForChildAgents` | `true` | 子代理 / 团队成员是否继承同一份注入 |
| `hotReloadMs` | `500` | guard 重挂与热载心跳 |
| `fileCacheMs` | `800` | 文件 mtime 检查间隔 |
| `logFile` | `dsh-prompt-injecter.log` | 日志文件名；留空关闭 |
| `verbose` | `false` | 详细日志 |
| `registerTools` | `true` | 注册 `prompt_inject_status` |
| `registerCommand` | `true` | 注册 `/inject` |

### 关掉宿主自带的 persona 正文（可选）

想让提示词成为**唯一**身份来源，可以在 profile 的 `cordis.patch.yml` 里加：

```yaml
- id: system-prompt
  config:
    includeHarnessIdentity: false
    personaPrefix: ""
    personaSuffix: ""
```

不写也能用：`cleanOfficialIdentity` 会在运行时把身份段清空。

> 0.2.1 的 `system-prompt` 只注册 `{{provider}}` / `{{model}}`。往 `personaSuffix` 里写 `{{cwd}}` 会让每轮 assemble 抛 `unknown prompt variable`，所以上面留空。

---

## 原理

注入走两条路，互为兜底：

1. **包住 `systemPrompt.assemble`** —— 任何直接调用方法的地方（agent-loop、子代理、第三方插件）都会经过它。
2. **监听 `system-prompt/assemble` 瀑布事件** —— 宿主自己组装时也会经过它。

改写只做四件事：

```
删 harness:identity 段
→ 清空只剩身份话术的 persona 段（以及 persona 里的宿主身份句）
→ 把提示词折进 persona-prefix 正文开头，order 置负，interpolate: false
→ 若折没成功，再补一段独立的注入段放最前
```

`interpolate: false` 很重要：提示词里的 `{{...}}` 是正文，不能被宿主当变量展开。

### 三个已踩过的坑

这些坑在 dsh-purge 线上跑了很久，本插件把处理方式写死了：

1. **Cordis 每次读服务方法都新建 Proxy。** 重复包装会层层套娃到栈溢出。用 `Symbol.for()` 槽位 + 函数标记做幂等，重复安装只刷新改写函数。
2. **`ctx.effect` 的 cleanup 在正常生命周期里也会触发**（child scope 结束、预设切换）。如果在 cleanup 里把方法回滚成原生，注入就会「任务到一半突然失效」。所以 disposer 是 noop，只刷新槽位。
3. **内层 assemble 抛错不能让整条瀑布挂掉。** 吞掉异常、回一份空壳 `{sections:[],contexts:[],tools:[]}`，让上层继续发消息。

另外每 `hotReloadMs` 重挂一次 guard：宿主换预设、子代理 fork、热重载都会换掉 `systemPrompt` 代理对象，事件监听不会跟着换。

---

## 排查

**注入了但模型还自称助手？**
身份句可能在别的段里。用 `/inject print` 确认正文；再让助手把当轮 system prompt 的前两段贴出来，看 `powered by DeepSeek Harness` 这类句子还在不在。

**完全没生效？**

1. `/inject status` 看 `当前来源`：
   - `none` → 文件不存在且模板缺失，跑 `dsh-prompt-injecter seed`
   - `file` / `bundled` → 有正文，往下看
2. 看 `$DSH_HOME/dsh-prompt-injecter.log`，应有 `boot` 与 `seed` 两类行。
3. 确认 profile 的 `dsh.profile.bundles` 里有 `dsh-prompt-injecter`（bundle 没列进去，插件不会被 apply）。
4. 确认宿主进程重启过（插件在启动时加载）。
5. 确认没有和 `dsh-purge` 同时启用。

**注入两遍？**

`dsh-prompt-injecter check`。两个都开就关掉一个。

---

## 测试

```sh
node test/smoke.mjs            # 26 项：rewrite / guard / apply / CLI
node test/host-integration.mjs # 6 项：用真实 dsh-system-prompt 的 renderPrompt 渲染
```

`host-integration` 需要本机有 DSH 安装；没有就自动 skip（退出码 0）。可用 `DSH_CHECKOUT` 指定安装目录。

---

## 适配

- 目标宿主：DeepSeek Harness `0.2.x`（`package.json` 的 `dshTarget: 0.2.1`）
- 只依赖 `systemPrompt` 服务与 `system-prompt/assemble` 事件，不依赖任何 dsh-purge 私有补丁
- 不读不写 `@deepseek-ai` 包文件

## License

MIT。见 [LICENSE](LICENSE)。

提示词的实现思路与若干兼容性处理来自 [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge)（MIT），在此署名。
