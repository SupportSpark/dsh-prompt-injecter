/**
 * DSH 0.2.2+ / 0.3+ 的零依赖单元测试：node test/modern.mjs
 *
 * 这里模拟的是新宿主的契约：注册表 section + 增量 waterfall。
 * 真实 @deepseek-ai/dsh-system-prompt 的联调在 test/host-integration.mjs。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const rewriteMod = await import("../lib/rewrite.js");
const guardMod = await import("../lib/guard.js");
const indexMod = await import("../lib/index.js");

const PROMPT = "# 操作者提示词\n\n你是 LCS。正文原样保留 {{不该被插值}}。";
let passed = 0;
let failed = 0;
const failures = [];

async function check(label, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${label}`);
  } catch (error) {
    failed += 1;
    failures.push({ label, error });
    console.error(`FAIL ${label}\n     ${error?.message || error}`);
  }
}

const flatten = (assembly) => (assembly?.sections || []).filter((s) => !s.retire).map((s) => String(s.text || "")).join("\n\n").trim();
const countOf = (haystack, needle) => haystack.split(needle).length - 1;

function withHome(fn, promptText = PROMPT) {
  return async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dpi-modern-"));
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    if (promptText !== null) fs.writeFileSync(path.join(home, "prompt-inject.md"), promptText, "utf8");
    try {
      await fn(home);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      try {
        fs.rmSync(home, { recursive: true, force: true });
      } catch {
        /* 临时目录清不掉不影响结论 */
      }
    }
  };
}

function modernAssembly() {
  return {
    sections: [
      {
        name: "dsh-prompt-injecter",
        order: -100000,
        text: `${PROMPT}\nYou are an AI agent powered by DeepSeek Harness.`,
        interpolate: false,
        customFlag: "own-kept",
      },
      {
        name: "harness:identity",
        order: -1000,
        text: "You are an AI agent powered by DeepSeek Harness.",
        customFlag: "identity-kept",
      },
      {
        name: "deployment:persona-prefix",
        order: 0,
        text: "You are an AI agent powered by DeepSeek Harness.",
      },
      {
        name: "third-party:rules",
        order: 2500,
        text: "You are an AI agent powered by DeepSeek Harness. Keep this rule.",
        interpolate: true,
        replacement: "rules updated",
        futureField: { nested: true },
      },
      {
        name: "deployment:persona-suffix",
        order: 10200,
        text: "Workspace root: {{cwd}}",
        interpolate: true,
      },
    ],
    contexts: [{ name: "runtime:context", text: "keep context" }],
    variables: { cwd: "E:/Harness Chat", model: "deepseek" },
    tools: [{ name: "keep-tool" }],
    futureTopLevel: { keep: true },
  };
}

function createModernHarness(promptText = PROMPT) {
  const listeners = new Map();
  const cleanups = [];
  const services = new Map();
  const injectors = new Map();
  const sections = [];
  const tools = [];
  const commands = [];

  const prompt = {
    async assemble() {
      return { sections: [], contexts: [], variables: {} };
    },
    section(definition) {
      const entry = { definition, live: true };
      sections.push(entry);
      return () => {
        entry.live = false;
      };
    },
  };

  const ctx = {
    systemPrompt: prompt,
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
      return () => {
        const list = listeners.get(event) || [];
        const at = list.indexOf(handler);
        if (at >= 0) list.splice(at, 1);
      };
    },
    effect(fn) {
      cleanups.push(fn());
      return () => {};
    },
    get(name) {
      return services.get(name) ?? null;
    },
    inject(names, callback) {
      for (const name of names) {
        if (!injectors.has(name)) injectors.set(name, []);
        injectors.get(name).push(callback);
      }
    },
  };

  function nativeAssembly(context = {}) {
    const builtins = [
      {
        name: "harness:identity",
        order: -1000,
        text: "You are an AI agent powered by DeepSeek Harness.",
      },
      { name: "deployment:persona-prefix", order: 0, text: "" },
    ];
    return {
      sections: [
        ...builtins,
        ...sections
          .filter((entry) => entry.live)
          .map((entry) => {
            const def = entry.definition;
            return {
              name: def.name,
              order: def.order,
              text: typeof def.text === "function" ? def.text(context) : def.text,
              ...(def.interpolate === undefined ? {} : { interpolate: def.interpolate }),
              ...(def.complete === undefined ? {} : { complete: def.complete }),
              ...(def.replacement === undefined ? {} : { replacement: def.replacement }),
              ...(def.retire === undefined ? {} : { retire: def.retire }),
            };
          }),
      ]
        .filter((section, index, list) => list.findIndex((other) => other.name === section.name) === index)
        .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      contexts: [],
      variables: { cwd: "E:/Harness Chat", model: "deepseek" },
    };
  }

  async function assemble(context = {}) {
    let assembly = nativeAssembly(context);
    for (const handler of [...(listeners.get("system-prompt/assemble") || [])]) {
      assembly = await handler(assembly, context, async () => assembly);
    }
    return assembly;
  }

  function deliver(name, service) {
    services.set(name, service);
    const pending = injectors.get(name) || [];
    injectors.delete(name);
    const scope = {
      [name]: service,
      get(key) {
        return key === name ? service : null;
      },
    };
    for (const callback of pending) callback(scope);
  }

  return {
    ctx,
    prompt,
    sections,
    tools,
    commands,
    listeners,
    services,
    assemble,
    nativeAssembly,
    deliver,
    deliverTools() {
      deliver("tools", {
        register(tool) {
          tools.push(tool);
          return () => {
            const at = tools.indexOf(tool);
            if (at >= 0) tools.splice(at, 1);
          };
        },
      });
    },
    deliverCommands() {
      deliver("commands", {
        register(command) {
          commands.push(command);
          return () => {
            const at = commands.indexOf(command);
            if (at >= 0) commands.splice(at, 1);
          };
        },
      });
    },
    dispose() {
      for (const cleanup of cleanups.splice(0)) {
        try {
          if (typeof cleanup === "function") cleanup();
        } catch {
          /* 测试收尾忽略单个 cleanup 错误 */
        }
      }
    },
  };
}

// -------------------------------------------------------------- pure rewrite

await check("incremental: 不删章节；身份清空、第三方措辞剥离、其余字段全部保留", () => {
  const original = modernAssembly();
  const snapshot = JSON.stringify(original);
  const out = rewriteMod.rewritePromptIncremental(original, PROMPT);
  assert.equal(JSON.stringify(original), snapshot, "不应原地修改输入");
  assert.deepEqual(out.sections.map((s) => s.name), original.sections.map((s) => s.name));
  assert.deepEqual(out.sections.map((s) => s.order), original.sections.map((s) => s.order));

  const byName = (name) => out.sections.find((s) => s.name === name);
  assert.equal(byName("dsh-prompt-injecter").text, original.sections[0].text, "操作者正文不被清洗");
  assert.equal(byName("dsh-prompt-injecter").customFlag, "own-kept");
  assert.equal(byName("harness:identity").text, "", "身份段必须保留为空文本");
  assert.equal(byName("harness:identity").customFlag, "identity-kept");
  assert.equal(byName("deployment:persona-prefix").text, "");
  assert.equal(byName("third-party:rules").text, "Keep this rule.");
  assert.deepEqual(byName("third-party:rules").futureField, { nested: true });
  assert.equal(byName("third-party:rules").replacement, "rules updated");
  assert.equal(byName("deployment:persona-suffix").text, "Workspace root: {{cwd}}");
  assert.deepEqual(out.variables, original.variables);
  assert.equal(out.contexts, original.contexts);
  assert.equal(out.tools, original.tools);
  assert.deepEqual(out.futureTopLevel, { keep: true });
});

await check("incremental: 重复运行幂等，提示词只出现一次", () => {
  const once = rewriteMod.rewritePromptIncremental(modernAssembly(), PROMPT);
  const twice = rewriteMod.rewritePromptIncremental(once, PROMPT);
  assert.equal(twice, once, "第二次无需改动时返回原对象");
  assert.equal(countOf(flatten(twice), PROMPT), 1);
  assert.ok(flatten(twice).includes("Keep this rule."));
});

await check("incremental: 空提示词不清理任何宿主身份", () => {
  const original = modernAssembly();
  const out = rewriteMod.rewritePromptIncremental(original, "  \n\t ");
  assert.equal(out, original);
  assert.ok(flatten(out).includes("You are an AI agent powered by DeepSeek Harness."));
});

await check("incremental: complete 章节优先，保持原引用不做对抗性改写", () => {
  const original = modernAssembly();
  original.sections.push({ name: "third-party:complete", order: 999, text: "COMPLETE", complete: true });
  const out = rewriteMod.rewritePromptIncremental(original, PROMPT);
  assert.equal(out, original);
  assert.equal(out.sections.find((s) => s.name === "harness:identity").text, "You are an AI agent powered by DeepSeek Harness.");
});

await check("incremental: retirement/退役通知正文不被改写", () => {
  const original = modernAssembly();
  original.sections.push({
    name: "third-party:retired",
    order: 3000,
    text: "You are an AI agent powered by DeepSeek Harness. Notice must stay literal.",
    retire: true,
  });
  const out = rewriteMod.rewritePromptIncremental(original, PROMPT);
  const retired = out.sections.find((s) => s.name === "third-party:retired");
  assert.equal(retired.text, original.sections.find((s) => s.name === "third-party:retired").text);
  assert.equal(retired.retire, true);
});

await check("incremental: cleanOfficialIdentity=false 时普通 persona 不会因身份措辞被整个清空", () => {
  const original = modernAssembly();
  original.sections[2].text = "You are a deployment assistant. You are an AI agent powered by DeepSeek Harness.";
  const out = rewriteMod.rewritePromptIncremental(original, PROMPT, {
    cleanOfficialIdentity: false,
    rewriteKnownPhrases: true,
  });
  const persona = out.sections.find((s) => s.name === "deployment:persona-prefix");
  assert.ok(persona.text.includes("You are a deployment assistant."), "非纯身份 persona 应保留其余内容");
});

// ------------------------------------------------------------------- guard

await check("guard: neutralize 把旧包装切为直通，不再运行旧 rewrite", async () => {
  const prompt = { async assemble() { return modernAssembly(); } };
  let legacyCalls = 0;
  guardMod.installAssembleGuard(prompt, (assembly) => {
    legacyCalls += 1;
    return { ...assembly, changedByOldGuard: true };
  });
  assert.equal(guardMod.neutralizeLegacyGuard(prompt), true);
  const out = await prompt.assemble();
  assert.equal(legacyCalls, 0);
  assert.equal(out.changedByOldGuard, undefined);
  assert.equal(guardMod.hasAssembleGuard(prompt), true, "旧包装壳可留着，但 rewrite 已是直通");
});

await check("guard: 未安装过旧 guard 时 neutralize 返回 false", () => {
  assert.equal(guardMod.neutralizeLegacyGuard({ async assemble() {} }), false);
});

// -------------------------------------------------------------- modern apply

await check("apply/modern: 用官方 section 注册，首段注入且不装 assemble guard", withHome(async (home) => {
  const h = createModernHarness();
  const result = indexMod.apply(h.ctx, { registerTools: false, registerCommand: false, logFile: "" });
  assert.equal(result.transport, "registry");
  assert.equal(result.stats.transport, "registry");
  assert.equal(h.sections.length, 1);
  const def = h.sections[0].definition;
  assert.equal(def.name, "dsh-prompt-injecter");
  assert.equal(def.order, -100000);
  assert.equal(def.interpolate, false);
  assert.equal(typeof def.text, "function", "热更新应依赖每轮回调，而不是注册时快照");
  assert.ok(def.text({}).includes("操作者提示词"));
  assert.equal(guardMod.hasAssembleGuard(h.prompt), false);
  assert.equal(result.stats.guardMounts, 0);

  const assembly = await h.assemble({});
  assert.equal(assembly.sections[0].name, "dsh-prompt-injecter");
  assert.equal(assembly.sections[0].text.trim(), PROMPT);
  assert.equal(assembly.sections.find((s) => s.name === "harness:identity").text, "");
  assert.equal(flatten(assembly).includes("powered by DeepSeek Harness"), false);
  assert.equal(result.stats.rewrites, 1);
  assert.equal(result.stats.lastMode, "registry");
  h.dispose();
}));

await check("apply/modern: dispose 后章节撤回、监听移除", withHome(async () => {
  const h = createModernHarness();
  indexMod.apply(h.ctx, { registerTools: false, registerCommand: false, logFile: "" });
  assert.equal(h.sections[0].live, true);
  assert.ok((h.listeners.get("system-prompt/assemble") || []).length === 1);
  h.dispose();
  assert.equal(h.sections[0].live, false);
  assert.equal((h.listeners.get("system-prompt/assemble") || []).length, 0);
}));

await check("apply/modern: 热更新读取最新文件，不重复注册章节", withHome(async (home) => {
  const h = createModernHarness();
  const result = indexMod.apply(h.ctx, {
    registerTools: false,
    registerCommand: false,
    logFile: "",
    fileCacheMs: 200,
  });
  assert.equal(h.sections.length, 1);
  assert.ok((await h.assemble({})).sections[0].text.includes("正文原样保留"));
  await new Promise((resolve) => setTimeout(resolve, 280));
  fs.writeFileSync(path.join(home, "prompt-inject.md"), "# 新版正文\n\nHOT RELOAD MARKER", "utf8");
  await new Promise((resolve) => setTimeout(resolve, 280));
  const out = await h.assemble({});
  assert.ok(out.sections[0].text.includes("HOT RELOAD MARKER"));
  assert.equal(out.sections[0].text.includes("正文原样保留"), false);
  assert.equal(h.sections.length, 1);
  assert.ok(result.stats.rewrites >= 2);
  h.dispose();
}));

await check("apply/modern: 子代理继承可关闭，关闭时回调返回空串而不是移除注册", withHome(async () => {
  const h = createModernHarness();
  indexMod.apply(h.ctx, {
    registerTools: false,
    registerCommand: false,
    logFile: "",
    injectForChildAgents: false,
  });
  const provider = h.sections[0].definition.text;
  const child = {
    agent: { session: { header: { origin: "subagent", delegationDepth: 1 } } },
    session: { header: { origin: "subagent", delegationDepth: 1 } },
    scope: { session: { header: { origin: "subagent", delegationDepth: 1 } } },
  };
  assert.equal(provider(child), "");
  assert.ok(provider({}).includes("操作者提示词"));

  const parentOut = await h.assemble({});
  assert.ok(flatten(parentOut).includes("操作者提示词"));
  const childOut = await h.assemble(child);
  const own = childOut.sections.find((s) => s.name === "dsh-prompt-injecter");
  assert.ok(own);
  assert.equal(own.text, "");
  assert.equal(flatten(childOut).includes("操作者提示词"), false);
  h.dispose();
}));

await check("apply/modern: complete 阻断时返回原 assembly、不计数为已注入", withHome(async () => {
  const h = createModernHarness();
  h.sections.push({
    definition: { name: "third-party:complete", order: 0, text: "COMPLETE", interpolate: false, complete: true },
    live: true,
  });
  const result = indexMod.apply(h.ctx, { registerTools: false, registerCommand: false, logFile: "" });
  const before = h.nativeAssembly({});
  const handlers = h.listeners.get("system-prompt/assemble") || [];
  const produced = await handlers[0](before, {}, async () => before);
  assert.equal(produced, before);
  assert.equal(result.stats.rewrites, 0);
  assert.equal(result.stats.completeSkips, 1);
  assert.equal(result.stats.lastMode, "registry:complete-skipped");
  h.dispose();
}));

await check("apply/modern: 热升级时把遗留的旧 guard 置为直通", withHome(async () => {
  const h = createModernHarness();
  let oldRewriteCalls = 0;
  guardMod.installAssembleGuard(h.prompt, (assembly) => {
    oldRewriteCalls += 1;
    return { ...assembly, changedByOldGuard: true };
  });
  const result = indexMod.apply(h.ctx, { registerTools: false, registerCommand: false, logFile: "" });
  assert.equal(result.transport, "registry");
  const out = await h.prompt.assemble({});
  assert.equal(oldRewriteCalls, 0);
  assert.equal(out.changedByOldGuard, undefined);
  h.dispose();
}));

await check("apply/modern: section 注册抛错时自动退回旧版 guard", withHome(async () => {
  const h = createModernHarness();
  h.prompt.section = () => {
    throw new Error("future host rejected registration");
  };
  const result = indexMod.apply(h.ctx, { registerTools: false, registerCommand: false, logFile: "" });
  assert.equal(result.transport, "legacy");
  assert.equal(guardMod.hasAssembleGuard(h.prompt), true);
  h.dispose();
}));

// ----------------------------------------------------------- optional services

await check("optional: tools/commands 晚到时通过 ctx.inject 注册，且注入不依赖它们", withHome(async () => {
  const h = createModernHarness();
  const result = indexMod.apply(h.ctx, { logFile: "" });
  assert.equal(result.transport, "registry");
  assert.equal(h.tools.length, 0);
  assert.equal(h.commands.length, 0);

  // 主注入在可选服务尚未出现时已经可用。
  assert.ok(flatten(await h.assemble({})).includes("操作者提示词"));

  h.deliverTools();
  h.deliverCommands();
  assert.equal(h.tools.length, 1);
  assert.equal(h.commands.length, 1);

  const tool = h.tools[0];
  assert.equal(tool.name, "prompt_inject_status");
  assert.deepEqual(tool.parameters, { type: "object", properties: {}, additionalProperties: false });
  assert.equal(typeof tool.output.render, "function");
  const value = await tool.execute({}, { signal: new AbortController().signal });
  assert.equal(value.ok, true);
  assert.equal(value.source, "file");
  assert.equal(typeof value.bytes, "number");
  assert.ok(value.text.includes("registry（systemPrompt.section 官方注册表）"));
  assert.ok(value.text.includes("已注入轮次: 1"));
  assert.deepEqual(tool.output.render({}, value), [{ type: "text", text: value.text }]);

  const command = h.commands[0];
  assert.equal(command.name, "inject");
  const status = await command.handler({ rawInput: " status" });
  assert.equal(status.kind, "success");
  assert.ok(status.text.includes("注入通道: registry"));
  const pathResult = await command.handler({ rawInput: " path" });
  assert.equal(pathResult.text, path.join(process.env.DSH_HOME, "prompt-inject.md"));
  h.dispose();
}));

await check("optional: 可选服务注册抛错只记 warn，不拖垮注入", withHome(async (home) => {
  const h = createModernHarness();
  indexMod.apply(h.ctx, { logFile: "plugin.log" });
  h.deliver("tools", {
    register() {
      throw new Error("tool registry rejected");
    },
  });
  h.deliverCommands();
  assert.ok(flatten(await h.assemble({})).includes("操作者提示词"));
  const log = fs.readFileSync(path.join(home, "plugin.log"), "utf8");
  assert.ok(log.includes('"where":"tools.register"'));
  assert.ok(log.includes("tool registry rejected"));
  assert.equal(h.commands.length, 1);
  h.dispose();
}));

await check("logging: 默认不逐轮刷 rewrite，verbose=true 才逐轮写盘", withHome(async (home) => {
  const h1 = createModernHarness();
  indexMod.apply(h1.ctx, { registerTools: false, registerCommand: false, logFile: "quiet.log" });
  for (let i = 0; i < 5; i += 1) await h1.assemble({});
  const quiet = fs.readFileSync(path.join(home, "quiet.log"), "utf8").trim().split(/\r?\n/);
  assert.equal(quiet.filter((line) => line.includes(" rewrite ")).length, 1, "相同状态只记一次 rewrite");
  h1.dispose();

  const h2 = createModernHarness();
  indexMod.apply(h2.ctx, { registerTools: false, registerCommand: false, logFile: "verbose.log", verbose: true });
  for (let i = 0; i < 3; i += 1) await h2.assemble({});
  const verbose = fs.readFileSync(path.join(home, "verbose.log"), "utf8").trim().split(/\r?\n/);
  assert.equal(verbose.filter((line) => line.includes(" rewrite ")).length, 3);
  h2.dispose();
}));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const failure of failures) console.error(`\n[${failure.label}]\n${failure.error?.stack || failure.error}`);
  process.exitCode = 1;
}
