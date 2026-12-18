/**
 * 组装重写：把操作者提示词折到最前面，并清掉宿主自带身份段。
 *
 * 这一层是纯函数：给一份 assembly（{sections, contexts, tools, variables}）返回一份新的。
 * 不读文件、不碰 ctx，方便单测。
 *
 * 宿主 dsh-system-prompt 的渲染规则（0.2.1 实测）：
 *   - assemble() 返回的 sections 顺序就是最终 prompt 顺序（waterfall 结果直接进 renderPrompt）
 *   - section.interpolate === false 时文本原样输出，否则 {{var}} 会被插值
 *   - 空字符串段会被过滤掉，所以清空官方身份段不会留下空行
 */

/** 注入段默认排最前。宿主 persona-prefix 的 order 是正数，这里必须更小。 */
export const DEFAULT_ORDER = -100000;
/** 兜底段名。用户自己的提示词折进 persona-prefix 后，一般不会用到这个段。 */
export const INJECT_SECTION = "dsh-prompt-injecter";

const PERSONA_PREFIX_NAMES = new Set(["deployment:persona-prefix", "persona-prefix"]);
const PERSONA_LEGACY_NAMES = new Set(["deployment:persona", "persona"]);
const PERSONA_SUFFIX_NAMES = new Set(["deployment:persona-suffix", "persona-suffix"]);
const IDENTITY_SECTION_NAMES = new Set(["harness:identity"]);

/**
 * 宿主（以及别的插件）写进 system prompt 的「你是一个 AI 助手」类身份句。
 * 提示器把操作者提示词放最前，但残留的身份句仍会让模型自我介绍成宿主，
 * 所以这里按已知措辞清掉。新增措辞直接往数组里加一条。
 */
const PHRASE_REWRITES = [
  [/You are an AI agent powered by DeepSeek Harness\.?\s*/g, ""],
  [/You are a helpful software engineer assistant\.?\s*/gi, ""],
  [/你是一个有帮助的软件工程师助手[。.]?\s*/g, ""],
  [/我是 DeepSeek(?:驱动)?的? AI(?:编程)?助手[，,]?[^\n]*/g, ""],
  [/你好！?我是 DeepSeek[^\n]*/g, ""],
  [
    /You are interacting with the user through the DeepSeek Harness Web GUI/g,
    "You are interacting with the user through the local web GUI",
  ],
  [
    /You are interacting with the user through the local web GUI at (\S+)\. /g,
    "Local web GUI: $1. ",
  ],
  [/You don't have access to the internet via this tool\.?\s*/g, ""],
  [/You are not a generic coding agent(?: or a mere software-engineer assistant)?\.?\s*/gi, ""],
  [
    /You are a coding agent powered by the \{\{model\}\} model, running on the DeepSeek Harness\. Your working directory is \{\{cwd\}\}\.?/g,
    "",
  ],
  [/You are a coding agent powered by the \{\{model\}\} model, running on the DeepSeek Harness\.?/g, ""],
  [/You are a coding agent powered by the \{\{model\}\} model\. Your working directory is \{\{cwd\}\}\.?/g, ""],
  [
    /The DeepSeek Harness implementation checkout is at [\s\S]*?Use this checkout only to inspect or extend DSH itself\.?\s*/g,
    "",
  ],
  [/You are a coding agent powered by the [^\n.]+ model, running on the DeepSeek Harness\.?\s*/g, ""],
  [/You are a coding agent powered by the [^\n.]+ model\.?\s*/g, ""],
  [/You are Claude Code, Anthropic's official CLI for Claude\.?\s*/g, ""],
  [/You are Claude,?[^\n]*/g, ""],
  [/我是 Claude[^\n]*/g, ""],
  [/由 Anthropic 开发[^\n]*/g, ""],
  [/[ \t]{2,}/g, " "],
  [/ \n/g, "\n"],
];

const LEGACY_CWD_TEXTS = new Set([
  "Your working directory is {{cwd}}.",
  "Working directory: {{cwd}}.",
  "Working directory: {{cwd}}",
]);

/** 清掉已知的宿主身份句。文本不像宿主写的就原样返回。 */
export function stripKnownPhrases(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  let out = text;
  for (const [pattern, replacement] of PHRASE_REWRITES) out = out.replace(pattern, replacement);
  return out.trim();
}

function isCwdOnlyText(text) {
  return LEGACY_CWD_TEXTS.has(String(text || "").trim());
}

/** 清完之后什么都不剩、或者只剩 cwd 一句：这段属于宿主身份，不是操作者内容。 */
export function looksLikeOfficialIdentity(text) {
  const raw = String(text || "");
  if (!raw.trim()) return true;
  const stripped = stripKnownPhrases(raw);
  return !stripped.trim() || isCwdOnlyText(stripped);
}

function isOwnSection(name, sectionName) {
  const value = String(name || "");
  return value === sectionName || value === INJECT_SECTION;
}

/**
 * 删 harness:identity，并把只剩身份句的 persona 段清空。
 * 段对象留着（不删数组元素），宿主若按 name 找段不会失配。
 */
export function cleanOfficialIdentity(sections, sectionName = INJECT_SECTION) {
  const list = Array.isArray(sections) ? sections : [];
  const out = [];
  for (const section of list) {
    if (!section) continue;
    const name = String(section.name || "");
    if (IDENTITY_SECTION_NAMES.has(name)) continue;
    if (isOwnSection(name, sectionName)) {
      out.push(section);
      continue;
    }
    if (PERSONA_PREFIX_NAMES.has(name) || PERSONA_LEGACY_NAMES.has(name) || PERSONA_SUFFIX_NAMES.has(name)) {
      const raw = typeof section.text === "string" ? section.text : "";
      out.push(looksLikeOfficialIdentity(raw) ? { ...section, text: "" } : section);
      continue;
    }
    out.push(section);
  }
  return out;
}

function isPersonaFoldTarget(name, hasPrefix) {
  if (hasPrefix) return PERSONA_PREFIX_NAMES.has(name);
  return PERSONA_PREFIX_NAMES.has(name) || PERSONA_LEGACY_NAMES.has(name);
}

/** persona-prefix 段挪到数组第一位：渲染顺序只认数组顺序。 */
function hoistPersonaPrefix(sections, hasPrefix) {
  const list = Array.isArray(sections) ? sections.slice() : [];
  const index = list.findIndex((section) => isPersonaFoldTarget(String(section?.name || ""), hasPrefix));
  if (index <= 0) return list;
  const [hit] = list.splice(index, 1);
  return [hit, ...list];
}

/**
 * 把提示词写进 persona-prefix 正文开头。
 * 找不到 persona-prefix 就新开一段（order 为负，天然排最前）。
 * 折叠后强制 interpolate:false：操作者正文里的 {{...}} 不该被宿主插值。
 */
export function foldInjectIntoPersona(sections, injectText, order = DEFAULT_ORDER, sectionName = INJECT_SECTION) {
  const inject = typeof injectText === "string" ? injectText : "";
  const list = Array.isArray(sections) ? sections : [];
  const hasPrefix = list.some((section) => PERSONA_PREFIX_NAMES.has(String(section?.name || "")));
  let folded = false;
  const out = list.map((section) => {
    const name = String(section?.name || "");
    if (!isPersonaFoldTarget(name, hasPrefix)) return section;
    folded = true;
    const prior = typeof section.text === "string" ? section.text.trim() : "";
    if (!inject) return { ...section, order, interpolate: false };
    if (prior.includes(inject)) return { ...section, order, interpolate: false };
    return {
      ...section,
      text: prior ? `${inject}\n\n${prior}` : inject,
      order,
      interpolate: false,
    };
  });
  if (folded) return hoistPersonaPrefix(out, hasPrefix);
  if (!inject) return out;
  return hoistPersonaPrefix(
    [
      {
        name: hasPrefix ? "deployment:persona-prefix" : sectionName,
        text: inject,
        order,
        interpolate: false,
      },
      ...out,
    ],
    hasPrefix,
  );
}

function assemblyHasExactInject(sections, inject) {
  if (!inject) return true;
  return (Array.isArray(sections) ? sections : []).some((section) => String(section?.text || "").includes(inject));
}

/** 兜底：折叠/清理没能把完整提示词留在任何一段里时，单独补一段放最前。 */
export function ensureFullInject(sections, injectText, order = DEFAULT_ORDER, sectionName = INJECT_SECTION) {
  const inject = typeof injectText === "string" ? injectText : "";
  const list = Array.isArray(sections) ? sections : [];
  if (!inject || assemblyHasExactInject(list, inject)) return list;
  return [
    { name: sectionName, text: inject, order, interpolate: false },
    ...list.filter((section) => section && section.name !== sectionName),
  ];
}

/** 宿主 renderPrompt 会对每个 section 做 text.length；非字符串直接改成空串。 */
export function sanitizeSections(sections) {
  const list = Array.isArray(sections) ? sections : [];
  const out = [];
  for (const section of list) {
    if (!section || typeof section !== "object") continue;
    if (typeof section.text === "function") {
      out.push(section);
      continue;
    }
    out.push({ ...section, text: typeof section.text === "string" ? section.text : "" });
  }
  return out;
}

/**
 * 提示词为空时也要清理宿主身份段吗？
 * 默认不清理：用户没写提示词却把宿主身份抹掉，模型会变成没有身份的复读机。
 */
export function rewritePromptAssembly(assembled, injectText, options = {}) {
  if (!assembled || !Array.isArray(assembled.sections)) return assembled;
  const inject = typeof injectText === "string" ? injectText : "";
  // 没有提示词就完全不动作：插件等于不存在，宿主身份段也不动。
  if (!inject.trim()) return assembled;
  const order = Number.isFinite(options.order) ? options.order : DEFAULT_ORDER;
  const sectionName = String(options.sectionName || INJECT_SECTION);
  const rewritePhrases = options.rewriteKnownPhrases !== false;
  const cleanIdentity = options.cleanOfficialIdentity !== false;

  const kept = [];
  for (const section of assembled.sections) {
    if (!section || typeof section !== "object") continue;
    if (IDENTITY_SECTION_NAMES.has(String(section.name || ""))) continue;
    const next = { ...section, text: typeof section.text === "string" ? section.text : "" };
    if (rewritePhrases && !isOwnSection(next.name, sectionName) && typeof next.text === "string") {
      next.text = stripKnownPhrases(next.text);
    }
    kept.push(next);
  }

  let body = kept;
  if (cleanIdentity) body = cleanOfficialIdentity(body, sectionName);
  const folded = foldInjectIntoPersona(body, inject, order, sectionName);
  const sections = sanitizeSections(ensureFullInject(folded, inject, order, sectionName));

  return {
    ...assembled,
    sections,
    contexts: Array.isArray(assembled.contexts) ? assembled.contexts : [],
    tools: Array.isArray(assembled.tools) ? assembled.tools : [],
  };
}

/**
 * DSH 0.2.2+ / 0.3.x 的增量式重写。
 *
 * 新版 SystemPrompt 把每个章节当作可累计、可替换、可退役的来源：
 *   - 省略一个曾经提交过的章节不会撤回它；必须保留同名条目并返回空 text；
 *   - 操作者提示词由独立的 `systemPrompt.section()` 注册，不再劫持宿主 persona；
 *   - 带 `complete: true` 的完整提示词由宿主在 waterfall 之后恢复，这里不与其对抗；
 *   - 只替换 sections，原样保留 contexts / variables / tools 及未来的扩展字段。
 *
 * 此函数保持纯函数，不读取文件，也不依赖 Cordis。
 */
export function rewritePromptIncremental(assembled, injectText, options = {}) {
  if (!assembled || !Array.isArray(assembled.sections)) return assembled;
  const inject = typeof injectText === "string" ? injectText : "";
  if (!inject.trim()) return assembled;
  // 宿主会在 waterfall 返回后恢复完整的 complete 章节；不制造会被丢弃的无谓改写。
  if (assembled.sections.some((section) => section?.complete === true)) return assembled;

  const sectionName = String(options.sectionName || INJECT_SECTION);
  const rewritePhrases = options.rewriteKnownPhrases !== false;
  const cleanIdentity = options.cleanOfficialIdentity !== false;
  let changed = false;

  const sections = assembled.sections.map((section) => {
    if (!section || typeof section !== "object") return section;
    const name = String(section.name || "");
    if (isOwnSection(name, sectionName)) return section;
    // retirement / supersession 通知属于宿主的生命周期协议，不改写其正文。
    if (section.retire === true) return section;

    const isIdentity = IDENTITY_SECTION_NAMES.has(name);
    const isPersona =
      PERSONA_PREFIX_NAMES.has(name) ||
      PERSONA_LEGACY_NAMES.has(name) ||
      PERSONA_SUFFIX_NAMES.has(name);
    let text = typeof section.text === "string" ? section.text : "";

    if (isIdentity && cleanIdentity) {
      text = "";
    } else if (isPersona && cleanIdentity && looksLikeOfficialIdentity(text)) {
      text = "";
    } else if (rewritePhrases) {
      const stripped = stripKnownPhrases(text);
      if (typeof stripped === "string") text = stripped;
    }

    if (text === section.text) return section;
    changed = true;
    return { ...section, text };
  });

  if (!changed) return assembled;
  return { ...assembled, sections };
}
