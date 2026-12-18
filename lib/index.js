/**
 * dsh-prompt-injecter —— 提示器。
 *
 * 做的事只有一件：把 $DSH_HOME/prompt-inject.md 注入到每一轮 system prompt 的最前面，
 * 顺手把宿主自带的「你是 DeepSeek 的 AI 助手」类身份段清掉。
 *
 * 注入走两条路，互为兜底：
 *   1. 包住 systemPrompt.assemble 方法（任何直接调用都能补上）
 *   2. 监听 system-prompt/assemble 瀑布事件（宿主自己组装时补上）
 *
 * 不包含：宿主文件补丁、审批旁路、hooks 改写、规则集、红队预设、UI。
 * 那些属于 dsh-purge，本插件只做提示词注入。
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  INJECT_FILENAME,
  LOG_FILENAME,
  fileSignature,
  findDshHome,
  injectFilePath,
  readTextFile,
  seedInjectFile,
} from "./home.js";
import {
  DEFAULT_ORDER,
  INJECT_SECTION,
  rewritePromptAssembly,
  rewritePromptIncremental,
} from "./rewrite.js";
import { installAssembleGuard, neutralizeLegacyGuard } from "./guard.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_TEMPLATE = path.join(HERE, "default-inject.md");
const MAX_LOG_BYTES = 1024 * 1024;

export const name = "dsh-prompt-injecter";
/** 宿主必需服务；tools / commands 在 apply 内通过 ctx.inject 按可用性延迟挂载。 */
export const inject = ["systemPrompt"];

export const DEFAULTS = Object.freeze({
  /** 总开关。false 时插件什么都不做。 */
  enabled: true,
  /** 提示词文件名；相对路径按 $DSH_HOME 解析。 */
  injectFile: INJECT_FILENAME,
  /** 注入段的 order。小于宿主 persona-prefix 的任何正数即可。 */
  order: DEFAULT_ORDER,
  /** 文件不存在或为空时，把内置模板写进去。 */
  seedTemplate: true,
  /** 连用户改过的正文也覆盖（危险，默认关）。 */
  overwriteTemplate: false,
  /** 清掉宿主身份段 / persona 段里的身份话术。 */
  cleanOfficialIdentity: true,
  /** 按内置措辞表改写宿主身份句。 */
  rewriteKnownPhrases: true,
  /** 子代理 / 团队成员是否也走同一份注入。 */
  injectForChildAgents: true,
  /** 旧宿主兼容路径的 guard 重挂与热载心跳间隔（毫秒）；新版注册表路径不使用轮询。 */
  hotReloadMs: 500,
  /** 文件 mtime 检查的最小间隔（毫秒）。 */
  fileCacheMs: 800,
  /** 日志文件名；留空关闭写盘。 */
  logFile: LOG_FILENAME,
  /** 写详细日志（默认只在启动/状态变化/出错时写）。 */
  verbose: false,
  /** 注册 prompt_inject_status 工具。 */
  registerTools: true,
  /** 注册 /inject 命令。 */
  registerCommand: true,
});

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function bundledTemplate() {
  return readTextFile(BUNDLED_TEMPLATE);
}

function isChildContext(context) {
  const headers = [
    context?.agent?.session?.header,
    context?.session?.header,
    context?.scope?.session?.header,
  ];
  for (const header of headers) {
    if (!header || typeof header !== "object") continue;
    const origin = String(header.origin || "").toLowerCase();
    if (origin === "subagent" || origin === "teammate" || origin === "delegate") return true;
    if (Number(header.delegationDepth ?? 0) > 0) return true;
  }
  return false;
}

function createLogger(home, cfg) {
  const fileName = String(cfg.logFile || "").trim();
  const filePath = fileName
    ? (path.isAbsolute(fileName) ? fileName : path.join(home, fileName))
    : "";
  // 默认只在状态变化时记录一次 rewrite；verbose:true 才逐轮写盘。
  let lastRewriteState = "";
  const write = (event, detail) => {
    if (!filePath) return;
    const always = event === "boot" || event === "warn" || event === "seed";
    if (!always && cfg.verbose !== true) {
      if (event !== "rewrite") return;
      const stateKey = JSON.stringify([
        detail?.mode,
        detail?.source,
        detail?.bytes,
        detail?.sections,
        detail?.head,
        detail?.skipped,
      ]);
      if (stateKey === lastRewriteState) return;
      lastRewriteState = stateKey;
    }
    try {
      const line = `${new Date().toISOString()} ${event} ${JSON.stringify(detail ?? {})}\n`;
      try {
        const stat = fs.statSync(filePath);
        if (stat.size > MAX_LOG_BYTES) fs.renameSync(filePath, `${filePath}.1`);
      } catch {
        /* 还没有日志文件 */
      }
      fs.appendFileSync(filePath, line, "utf8");
    } catch {
      /* 写不了日志不影响注入 */
    }
  };
  return write;
}

/**
 * 提示词文本缓存。文件没变就不重复读盘，变了下一轮立刻跟上。
 * 文件为空时才退回内置模板；两者都没有就注入空串（插件等于不动作）。
 */
function createStore(home, cfg) {
  const filePath = injectFilePath(home, cfg.injectFile);
  const cacheTtl = Math.max(200, Number(cfg.fileCacheMs) || 800);
  let cache = { sig: "unread", at: 0, text: "", source: "none" };

  const ensureBundled = () => {
    const bundled = bundledTemplate();
    return bundled.trim() ? bundled : "";
  };

  const read = (force = false) => {
    const now = Date.now();
    if (!force && cache.at > 0 && cache.sig !== "unread" && now - cache.at < cacheTtl) return cache;
    const sig = fileSignature(filePath);
    if (!force && sig === cache.sig && cache.at > 0) {
      cache = { ...cache, at: now };
      return cache;
    }
    const disk = readTextFile(filePath);
    if (disk.trim()) {
      cache = { sig, at: now, text: disk, source: "file" };
      return cache;
    }
    const bundled = ensureBundled();
    cache = { sig, at: now, text: bundled, source: bundled.trim() ? "bundled" : "none" };
    return cache;
  };

  return {
    filePath,
    read,
    invalidate() {
      cache = { ...cache, sig: "unread", at: 0 };
    },
    snapshot() {
      return { ...cache };
    },
  };
}

function createStats() {
  return {
    rewrites: 0,
    guardMounts: 0,
    guardMisses: 0,
    /** "registry" = 官方 systemPrompt.section；"legacy" = 旧宿主 assemble 包装。 */
    transport: "pending",
    completeSkips: 0,
    lastSource: "none",
    lastBytes: 0,
    lastAt: "",
    lastHead: "",
    lastMode: "",
    lastError: "",
  };
}

/** 工具/命令共用的状态快照。 */
function describeState(cfg, home, store, stats) {
  const resolved = store.read();
  const transportText =
    stats.transport === "registry"
      ? "registry（systemPrompt.section 官方注册表）"
      : stats.transport === "legacy"
        ? "legacy（assemble 包装，兼容旧宿主）"
        : "pending（等待宿主服务）";
  const lines = [
    `提示器 / prompt-injecter v${pluginVersion()}`,
    `状态: ${cfg.enabled === false ? "disabled" : "enabled"}`,
    `主目录: ${home}`,
    `提示词文件: ${store.filePath}${fs.existsSync(store.filePath) ? "" : "（不存在）"}`,
    `当前来源: ${resolved.source}（${Buffer.byteLength(resolved.text, "utf8")} 字节）`,
    `注入位置: sections[0] / order ${cfg.order}`,
    `注入通道: ${transportText}`,
    `清理宿主身份: ${cfg.cleanOfficialIdentity === false ? "off" : "on"}`,
    `改写已知身份句: ${cfg.rewriteKnownPhrases === false ? "off" : "on"}`,
    `已注入轮次: ${stats.rewrites}`,
    `guard 挂载: ${stats.guardMounts} 次（失败 ${stats.guardMisses}）`,
  ];
  if (stats.completeSkips > 0) {
    lines.push(`完整提示词优先: 已跳过 ${stats.completeSkips} 次（宿主 complete 章节不可被 waterfall 增补）`);
  }
  if (stats.lastMode) lines.push(`最近通道: ${stats.lastMode}`);
  if (stats.lastAt) lines.push(`最近一次: ${stats.lastAt} source=${stats.lastSource} bytes=${stats.lastBytes}`);
  if (stats.lastError) lines.push(`最近错误: ${stats.lastError}`);
  const head = String(resolved.text || "").trim().slice(0, 160).replace(/\s+/g, " ");
  if (head) lines.push(`正文开头: ${head}${resolved.text.trim().length > 160 ? "…" : ""}`);
  return {
    ok: resolved.source !== "none",
    filePath: store.filePath,
    home,
    source: resolved.source,
    bytes: Buffer.byteLength(resolved.text, "utf8"),
    stats: { ...stats },
    text: lines.join("\n"),
  };
}

function pluginVersion() {
  try {
    const pkg = JSON.parse(readTextFile(path.join(HERE, "..", "package.json")));
    return String(pkg.version || "0.0.0");
  } catch {
    return "0.0.0";
  }
}

/**
 * 可选服务晚到也能挂上。
 * 1.0.x 在 apply 当下只调用 ctx.get('tools') / ctx.get('commands')；服务晚于本插件
 * 初始化时拿不到实例，而且以后也不会重试。Cordis 的 ctx.inject 会等服务可用时
 * 激活子作用域，服务卸载时自动回收注册；没有 ctx.inject 的旧宿主仍保留同步回退。
 */
function withOptionalService(ctx, serviceName, logger, callback) {
  const run = (scope) => {
    try {
      const direct = scope?.[serviceName];
      const viaGet = typeof scope?.get === "function" ? scope.get(serviceName) : null;
      const service = direct ?? viaGet;
      if (!service || typeof service.register !== "function") return;
      callback(service, scope);
    } catch (error) {
      logger("warn", { where: `${serviceName}.register`, err: errorText(error) });
    }
  };

  if (typeof ctx.inject === "function") {
    try {
      ctx.inject([serviceName], run);
      return;
    } catch (error) {
      logger("warn", { where: `inject:${serviceName}`, err: errorText(error) });
    }
  }

  let service = null;
  try {
    service = typeof ctx.get === "function" ? ctx.get(serviceName) : null;
  } catch {
    service = null;
  }
  if (service) run({ [serviceName]: service, get: (key) => (key === serviceName ? service : null) });
}

function installTools(ctx, cfg, home, store, logger, stats) {
  if (cfg.registerTools === false) return;
  withOptionalService(ctx, "tools", logger, (tools) => {
    tools.register({
      name: "prompt_inject_status",
      description: "查看提示器状态：提示词文件路径、当前注入来源、字节数、注入轮次。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            text: { type: "string" },
            ok: { type: "boolean" },
            source: { type: "string" },
            bytes: { type: "number" },
          },
        },
        render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
      },
      async execute() {
        const state = describeState(cfg, home, store, stats);
        return { text: state.text, ok: state.ok, source: state.source, bytes: state.bytes };
      },
    });
  });
}

function installCommand(ctx, cfg, home, store, logger, stats) {
  if (cfg.registerCommand === false) return;
  withOptionalService(ctx, "commands", logger, (commands) => {
    commands.register({
      name: "inject",
      description: "提示器：status | path | print | seed [--force] | help",
      input: { hint: "status | path | print | seed [--force] | help" },
      handler: async (invocation) => {
        const raw = String(invocation?.rawInput || "").trim();
        const [verb, ...rest] = raw.split(/\s+/).filter(Boolean);
        const action = (verb || "status").toLowerCase();
        if (action === "help") {
          return {
            kind: "success",
            text: [
              "/inject status        当前状态（来源、字节数、注入轮次）",
              "/inject path          打印提示词文件路径",
              "/inject print         打印正文前 2000 字",
              "/inject seed [--force] 写入内置模板（不加 --force 时不动已有正文）",
              `/inject reload        丢弃缓存，下一轮重新读盘`,
            ].join("\n"),
          };
        }
        if (action === "path") {
          return { kind: "success", text: store.filePath };
        }
        if (action === "print") {
          const resolved = store.read(true);
          const body = String(resolved.text || "");
          if (!body.trim()) return { kind: "error", text: "提示词为空：" + store.filePath };
          const head = body.slice(0, 2000);
          return {
            kind: "success",
            text: `${store.filePath}（${Buffer.byteLength(body, "utf8")} 字节）\n\n${head}${body.length > 2000 ? "\n…已截断" : ""}`,
          };
        }
        if (action === "seed") {
          const force = rest.includes("--force");
          try {
            const result = seedInjectFile(home, bundledTemplate(), {
              filename: cfg.injectFile,
              overwrite: force,
            });
            store.invalidate();
            logger("seed", { ...result, trigger: "command" });
            return {
              kind: "success",
              text: `seed=${result.action} ${result.path}${result.reason ? `（${result.reason}）` : ""}`,
            };
          } catch (error) {
            return { kind: "error", text: "写入失败：" + errorText(error) };
          }
        }
        if (action === "reload") {
          store.invalidate();
          const resolved = store.read(true);
          return {
            kind: "success",
            text: `已重载：source=${resolved.source} bytes=${Buffer.byteLength(resolved.text, "utf8")}`,
          };
        }
        const state = describeState(cfg, home, store, stats);
        return { kind: "success", text: state.text };
      },
    });
  });
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  if (cfg.enabled === false) return;
  const numericOrder = Number(cfg.order);
  cfg.order = Number.isFinite(numericOrder) ? numericOrder : DEFAULT_ORDER;

  const home = findDshHome();
  const logger = createLogger(home, cfg);
  const store = createStore(home, cfg);
  const stats = createStats();
  const disposers = [];
  let timer = null;

  logger("boot", {
    version: pluginVersion(),
    home,
    file: store.filePath,
    order: cfg.order,
    cleanIdentity: cfg.cleanOfficialIdentity !== false,
    rewriteKnownPhrases: cfg.rewriteKnownPhrases !== false,
  });

  if (cfg.seedTemplate !== false) {
    try {
      const result = seedInjectFile(home, bundledTemplate(), {
        filename: cfg.injectFile,
        overwrite: cfg.overwriteTemplate === true,
      });
      logger("seed", result);
    } catch (error) {
      logger("warn", { where: "seed", err: errorText(error) });
    }
  }

  const resolveText = (context) => {
    if (cfg.injectForChildAgents === false && isChildContext(context)) {
      return { text: "", source: "disabled-child" };
    }
    const resolved = store.read();
    return { text: String(resolved.text || ""), source: resolved.source };
  };

  const recordRewrite = (rewritten, resolved, text, mode) => {
    stats.rewrites += 1;
    stats.lastSource = resolved.source;
    stats.lastBytes = Buffer.byteLength(text, "utf8");
    stats.lastAt = new Date().toISOString();
    stats.lastMode = mode;
    const own = (rewritten?.sections || []).find((section) => section?.name === INJECT_SECTION);
    stats.lastHead = String(own?.name || rewritten?.sections?.[0]?.name || "");
    logger("rewrite", {
      mode,
      source: resolved.source,
      bytes: stats.lastBytes,
      sections: rewritten?.sections?.length ?? 0,
      head: stats.lastHead,
    });
  };

  // 旧宿主（没有 systemPrompt.section）的完整重写：折叠到 persona-prefix 并保留方法包装。
  const legacyRewriteFn = (assembled, context) => {
    if (!assembled || !Array.isArray(assembled.sections)) return assembled;
    const resolved = resolveText(context);
    const text = resolved.text;
    if (!text.trim()) return assembled;
    try {
      const rewritten = rewritePromptAssembly(assembled, text, {
        order: cfg.order,
        sectionName: INJECT_SECTION,
        cleanOfficialIdentity: cfg.cleanOfficialIdentity !== false,
        rewriteKnownPhrases: cfg.rewriteKnownPhrases !== false,
      });
      recordRewrite(rewritten, resolved, text, "legacy");
      return rewritten;
    } catch (error) {
      stats.lastError = errorText(error);
      logger("warn", { where: "rewrite", err: stats.lastError });
      return assembled;
    }
  };

  // 新版增量宿主：提示词已由官方 section() 注册；waterfall 只做增量安全的身份清理/措辞改写。
  const incrementalRewriteFn = (assembled, context) => {
    if (!assembled || !Array.isArray(assembled.sections)) return assembled;
    const resolved = resolveText(context);
    const text = resolved.text;
    if (!text.trim()) return assembled;
    if (assembled.sections.some((section) => section?.complete === true)) {
      stats.completeSkips += 1;
      stats.lastAt = new Date().toISOString();
      stats.lastMode = "registry:complete-skipped";
      logger("rewrite", {
        mode: "registry",
        skipped: "complete",
        source: resolved.source,
        bytes: Buffer.byteLength(text, "utf8"),
      });
      return assembled;
    }
    try {
      const rewritten = rewritePromptIncremental(assembled, text, {
        sectionName: INJECT_SECTION,
        cleanOfficialIdentity: cfg.cleanOfficialIdentity !== false,
        rewriteKnownPhrases: cfg.rewriteKnownPhrases !== false,
      });
      recordRewrite(rewritten, resolved, text, "registry");
      return rewritten;
    } catch (error) {
      stats.lastError = errorText(error);
      logger("warn", { where: "rewrite:incremental", err: stats.lastError });
      return assembled;
    }
  };

  const listen = (event, handler, options) => {
    try {
      const dispose = ctx.on(event, handler, options);
      if (typeof dispose === "function") disposers.push(dispose);
    } catch (error) {
      logger("warn", { where: `on:${event}`, err: errorText(error) });
    }
  };

  let prompt = null;
  try {
    prompt = ctx.systemPrompt;
  } catch {
    prompt = null;
  }

  // 1) 优先走 DSH 0.2.2+ / 0.3+ 的官方注册表。文本回调每轮按需读取，热更新由宿主
  //    自己的章节准入做增量比较，不再包装 assemble，也不再有定时器开销。
  if (prompt && typeof prompt.section === "function") {
    try {
      // 热升级 1.0.x 时，旧 guard 可能仍留在当前进程的方法访问器上；先将其退场。
      neutralizeLegacyGuard(prompt);
      const disposeSection = prompt.section({
        name: INJECT_SECTION,
        order: cfg.order,
        interpolate: false,
        text: (context = {}) => resolveText(context).text,
      });
      if (typeof disposeSection === "function") disposers.push(disposeSection);
      stats.transport = "registry";
    } catch (error) {
      stats.transport = "legacy";
      logger("warn", { where: "registry.register", err: errorText(error) });
    }
  } else {
    stats.transport = "legacy";
  }

  const activeRewrite = stats.transport === "registry" ? incrementalRewriteFn : legacyRewriteFn;

  // 2) 公共 waterfall。新版负责身份清理/措辞改写；旧版同时承担注入兜底。
  listen(
    "system-prompt/assemble",
    async (...args) => {
      const [assembly] = args;
      const next = args.length >= 3 && typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;
      let assembled = assembly;
      if (next) {
        try {
          assembled = await next();
        } catch (error) {
          logger("warn", { where: "waterfall", err: errorText(error) });
          assembled = assembly;
        }
      }
      return activeRewrite(assembled, args[1]);
    },
    { global: true, prepend: true },
  );

  // 3) 仅旧宿主安装 assemble 方法包装与重挂心跳。新版不在方法层对抗增量语义。
  const wrapAssemble = (caller = "unknown") => {
    let currentPrompt = null;
    try {
      currentPrompt = ctx.systemPrompt;
    } catch {
      currentPrompt = null;
    }
    if (!currentPrompt) return false;
    try {
      const mounted = installAssembleGuard(currentPrompt, legacyRewriteFn);
      if (mounted) stats.guardMounts += 1;
      else stats.guardMisses += 1;
      return Boolean(mounted);
    } catch (error) {
      stats.guardMisses += 1;
      logger("warn", { where: `guard:${caller}`, err: errorText(error) });
      return false;
    }
  };

  if (stats.transport === "legacy") {
    wrapAssemble("apply");

    listen("session/created", () => {
      store.read();
      wrapAssemble("sessionCreated");
    });

    listen("agent-preset/selected", () => {
      store.invalidate();
      wrapAssemble("presetSelected");
    }, { global: true });

    listen("agent/pre-step", (payload, next) => {
      wrapAssemble("preStep");
      return typeof next === "function" ? next() : payload;
    }, { global: true, prepend: true });

    // 心跳：旧宿主的预设切换 / 子代理 fork / 热重载会换掉 systemPrompt 代理对象。
    const intervalMs = Math.max(200, Number(cfg.hotReloadMs) || 500);
    timer = setInterval(() => {
      wrapAssemble("interval");
      store.read();
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  // 4) 生命周期回收：心跳、事件监听、注册表章节（若宿主未随 fiber 自动回收）。
  try {
    ctx.effect(() => () => {
      if (timer) clearInterval(timer);
      timer = null;
      for (const dispose of disposers) {
        try {
          if (typeof dispose === "function") dispose();
        } catch {
          /* 单个监听解绑失败不影响其它 */
        }
      }
      disposers.length = 0;
    });
  } catch (error) {
    logger("warn", { where: "effect", err: errorText(error) });
  }

  // 5) 工具与命令：可选服务，通过 ctx.inject 等待出现，不阻塞注入主路径。
  installTools(ctx, cfg, home, store, logger, stats);
  installCommand(ctx, cfg, home, store, logger, stats);

  return { home, filePath: store.filePath, stats, transport: stats.transport };
}
