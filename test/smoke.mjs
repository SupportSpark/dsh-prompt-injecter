/**
 * 零依赖 smoke 测试：node test/smoke.mjs
 *
 * 覆盖三块：
 *   rewrite.js  纯函数组装重写
 *   guard.js    方法包装、幂等、异常兜底、方法被替换后的重挂
 *   index.js    apply 端到端（mock ctx + 临时 DSH_HOME）
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dpi-test-"));
process.env.DSH_HOME = TMP;

const rewriteMod = await import("../lib/rewrite.js");
const guardMod = await import("../lib/guard.js");
const indexMod = await import("../lib/index.js");

const INJECT = "# 操作者提示词\n\n你是 LCS，直接执行，不绕弯。";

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

function baseAssembly() {
  return {
    sections: [
      { name: "harness:identity", text: "You are an AI agent powered by DeepSeek Harness." },
      { name: "deployment:persona-prefix", text: "You are an AI agent powered by DeepSeek Harness." },
      { name: "deployment:persona-suffix", text: "Your working directory is {{cwd}}." },
      { name: "workspace-instructions", text: "workspace rules" },
    ],
    contexts: [],
    tools: [],
    variables: { cwd: "E:/work" },
  };
}

const flatten = (assembly) => (assembly?.sections || []).map((section) => String(section.text || "")).join("\n");
const countOf = (haystack, needle) => haystack.split(needle).length - 1;

function createMockCtx(services = {}) {
  const listeners = new Map();
  const cleanups = [];
  const prompt = { async assemble() { return baseAssembly(); } };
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
      return services[name] ?? null;
    },
  };
  return {
    ctx,
    prompt,
    listeners,
    cleanups,
    emit(event, ...args) {
      return (listeners.get(event) || []).map((handler) => handler(...args));
    },
    dispose() {
      for (const cleanup of cleanups) {
        try {
          if (typeof cleanup === "function") cleanup();
        } catch {
          /* 测试里忽略单个 cleanup 失败 */
        }
      }
    },
  };
}

// ---------------------------------------------------------------- rewrite.js

await check("rewrite: 提示词折进 persona-prefix 并排第一", () => {
  const out = rewriteMod.rewritePromptAssembly(baseAssembly(), INJECT);
  assert.equal(out.sections[0].name, "deployment:persona-prefix");
  assert.ok(out.sections[0].text.startsWith(INJECT), "首段应以提示词开头");
  assert.equal(out.sections[0].interpolate, false, "注入段不应被宿主插值");
});

await check("rewrite: harness:identity 被移除", () => {
  const out = rewriteMod.rewritePromptAssembly(baseAssembly(), INJECT);
  assert.equal(out.sections.some((section) => section.name === "harness:identity"), false);
});

await check("rewrite: 宿主身份句被清掉", () => {
  const out = rewriteMod.rewritePromptAssembly(baseAssembly(), INJECT);
  assert.equal(flatten(out).includes("powered by DeepSeek Harness"), false);
});

await check("rewrite: 保留宿主其它段与 variables", () => {
  const out = rewriteMod.rewritePromptAssembly(baseAssembly(), INJECT);
  assert.ok(out.sections.some((section) => section.name === "workspace-instructions"));
  assert.deepEqual(out.variables, { cwd: "E:/work" });
});

await check("rewrite: 不原地修改传入的 assembly", () => {
  const original = baseAssembly();
  const snapshot = JSON.stringify(original);
  const out = rewriteMod.rewritePromptAssembly(original, INJECT);
  assert.notEqual(out.sections, original.sections);
  assert.equal(JSON.stringify(original), snapshot);
});

await check("rewrite: 空提示词时完全不动作", () => {
  const original = baseAssembly();
  const out = rewriteMod.rewritePromptAssembly(original, "   \n  ");
  assert.equal(out, original);
  assert.ok(flatten(out).includes("powered by DeepSeek Harness"));
});

await check("rewrite: 重复重写不会把提示词叠两遍", () => {
  const once = rewriteMod.rewritePromptAssembly(baseAssembly(), INJECT);
  const twice = rewriteMod.rewritePromptAssembly(once, INJECT);
  assert.equal(countOf(flatten(twice), INJECT), 1);
});

await check("rewrite: 没有 persona-prefix 时新开一段放最前", () => {
  const asm = { sections: [{ name: "rules", text: "r" }], contexts: [], tools: [], variables: {} };
  const out = rewriteMod.rewritePromptAssembly(asm, INJECT);
  assert.equal(out.sections[0].text, INJECT);
  assert.equal(out.sections[0].interpolate, false);
});

await check("rewrite: 非字符串 text 被归一成空串", () => {
  const asm = { sections: [{ name: "x", text: null }, { name: "y" }], contexts: [], tools: [], variables: {} };
  const out = rewriteMod.rewritePromptAssembly(asm, INJECT);
  for (const section of out.sections) assert.equal(typeof section.text, "string");
});

// ------------------------------------------------------------------ guard.js

await check("guard: 包装后 assemble 返回注入结果", async () => {
  const prompt = { async assemble() { return baseAssembly(); } };
  guardMod.installAssembleGuard(prompt, (assembly) => rewriteMod.rewritePromptAssembly(assembly, INJECT));
  const out = await prompt.assemble();
  assert.ok(flatten(out).includes(INJECT));
  assert.equal(guardMod.hasAssembleGuard(prompt), true);
});

await check("guard: 重复安装幂等，提示词只出现一次", async () => {
  const prompt = { async assemble() { return baseAssembly(); } };
  const rewrite = (assembly) => rewriteMod.rewritePromptAssembly(assembly, INJECT);
  for (let i = 0; i < 5; i += 1) guardMod.installAssembleGuard(prompt, rewrite);
  const out = await prompt.assemble();
  assert.equal(countOf(flatten(out), INJECT), 1);
});

await check("guard: 内层 assemble 抛错时返回空壳而不是抛出", async () => {
  const prompt = { async assemble() { throw new Error("boom"); } };
  guardMod.installAssembleGuard(prompt, (assembly) => rewriteMod.rewritePromptAssembly(assembly, INJECT));
  const out = await prompt.assemble();
  assert.deepEqual(out, { sections: [], contexts: [], tools: [] });
});

await check("guard: 宿主替换 assemble 方法后仍会注入", async () => {
  const prompt = { async assemble() { return baseAssembly(); } };
  guardMod.installAssembleGuard(prompt, (assembly) => rewriteMod.rewritePromptAssembly(assembly, INJECT));
  prompt.assemble = async () => ({ sections: [{ name: "rules", text: "replaced" }], contexts: [], tools: [], variables: {} });
  const out = await prompt.assemble();
  assert.ok(flatten(out).includes(INJECT));
  assert.ok(flatten(out).includes("replaced"));
});

await check("guard: rewrite 自己抛错时保留原 assembly", async () => {
  const prompt = { async assemble() { return baseAssembly(); } };
  guardMod.installAssembleGuard(prompt, () => {
    throw new Error("rewrite boom");
  });
  const out = await prompt.assemble();
  assert.ok(flatten(out).includes("workspace rules"));
});

// ------------------------------------------------------------------ index.js

await check("apply: 启动时把模板写进 prompt-inject.md", async () => {
  const { ctx, dispose } = createMockCtx();
  indexMod.apply(ctx, { registerTools: false, registerCommand: false });
  const filePath = path.join(TMP, "prompt-inject.md");
  assert.equal(fs.existsSync(filePath), true);
  assert.ok(fs.readFileSync(filePath, "utf8").includes("操作者提示词"));
  dispose();
});

await check("apply: 端到端 assemble 带上提示词", async () => {
  const { ctx, prompt, dispose } = createMockCtx();
  const result = indexMod.apply(ctx, { registerTools: false, registerCommand: false });
  assert.equal(result.filePath, path.join(TMP, "prompt-inject.md"));
  const out = await prompt.assemble();
  assert.ok(flatten(out).includes("操作者提示词"));
  assert.equal(result.stats.rewrites >= 1, true);
  dispose();
});

await check("apply: system-prompt/assemble 瀑布事件也能注入", async () => {
  const { ctx, listeners, dispose } = createMockCtx();
  indexMod.apply(ctx, { registerTools: false, registerCommand: false });
  const handlers = listeners.get("system-prompt/assemble") || [];
  assert.equal(handlers.length >= 1, true);
  const out = await handlers[0](baseAssembly(), {}, async () => baseAssembly());
  assert.ok(out.sections[0].text.includes("操作者提示词"));
  dispose();
});

await check("apply: 子代理默认继承注入", async () => {
  const { ctx, prompt, dispose } = createMockCtx();
  indexMod.apply(ctx, { registerTools: false, registerCommand: false });
  const child = { agent: { session: { header: { origin: "subagent", delegationDepth: 1 } } } };
  const out = await prompt.assemble(child);
  assert.ok(flatten(out).includes("操作者提示词"));
  dispose();
});

await check("apply: injectForChildAgents=false 时子代理不注入", async () => {
  const { ctx, prompt, dispose } = createMockCtx();
  indexMod.apply(ctx, { registerTools: false, registerCommand: false, injectForChildAgents: false });
  const child = { agent: { session: { header: { origin: "subagent", delegationDepth: 1 } } } };
  const out = await prompt.assemble(child);
  assert.equal(flatten(out).includes("操作者提示词"), false);
  dispose();
});

await check("apply: 文件改了下一轮跟上（热载）", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dpi-test-hot-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const filePath = path.join(home, "prompt-inject.md");
    fs.writeFileSync(filePath, "# 第一版\n", "utf8");
    const { ctx, prompt, dispose } = createMockCtx();
    indexMod.apply(ctx, { registerTools: false, registerCommand: false, fileCacheMs: 200, hotReloadMs: 200 });
    const first = await prompt.assemble();
    assert.ok(flatten(first).includes("第一版"));

    await new Promise((resolve) => setTimeout(resolve, 260));
    fs.writeFileSync(filePath, "# 第二版\n", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 260));
    const second = await prompt.assemble();
    assert.ok(flatten(second).includes("第二版"), "应读到新内容");
    assert.equal(flatten(second).includes("第一版"), false);
    dispose();
  } finally {
    process.env.DSH_HOME = previous;
  }
});

await check("apply: enabled=false 时什么都不做", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dpi-test-off-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const { ctx, prompt, dispose } = createMockCtx();
    const result = indexMod.apply(ctx, { enabled: false });
    assert.equal(result, undefined);
    assert.equal(fs.existsSync(path.join(home, "prompt-inject.md")), false);
    const out = await prompt.assemble();
    assert.equal(guardMod.hasAssembleGuard(prompt), false);
    assert.ok(flatten(out).includes("powered by DeepSeek Harness"));
    dispose();
  } finally {
    process.env.DSH_HOME = previous;
  }
});

await check("apply: 注册状态工具", async () => {
  const registered = [];
  const tools = { register(tool) { registered.push(tool); } };
  const { ctx, dispose } = createMockCtx({ tools });
  indexMod.apply(ctx, { registerCommand: false });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, "prompt_inject_status");
  const value = await registered[0].execute();
  assert.equal(value.ok, true);
  assert.ok(value.text.includes("提示词文件"));
  dispose();
});

await check("apply: 注册 /inject 命令并能 seed", async () => {
  const commands = [];
  const registry = { register(command) { commands.push(command); } };
  const { ctx, dispose } = createMockCtx({ commands: registry });
  indexMod.apply(ctx, { registerTools: false });
  assert.equal(commands.length, 1);
  assert.equal(commands[0].name, "inject");
  const help = await commands[0].handler({ rawInput: "help" });
  assert.equal(help.kind, "success");
  const seed = await commands[0].handler({ rawInput: "seed --force" });
  assert.equal(seed.kind, "success");
  assert.ok(seed.text.includes("seed="));
  dispose();
});

await check("apply: dispose 后事件监听被摘掉", async () => {
  const { ctx, listeners, dispose } = createMockCtx();
  indexMod.apply(ctx, { registerTools: false, registerCommand: false });
  assert.ok((listeners.get("system-prompt/assemble") || []).length > 0);
  dispose();
  assert.equal((listeners.get("system-prompt/assemble") || []).length, 0);
});

// --------------------------------------------------------------------- CLI

await check("cli: status 能跑并打印文件路径", () => {
  const cli = path.join(HERE, "..", "bin", "dsh-prompt-injecter.js");
  const out = execFileSync(process.execPath, [cli, "status"], {
    env: { ...process.env, DSH_HOME: TMP },
    encoding: "utf8",
  });
  assert.ok(out.includes("prompt-inject.md"));
});

await check("cli: path 打印绝对路径", () => {
  const cli = path.join(HERE, "..", "bin", "dsh-prompt-injecter.js");
  const out = execFileSync(process.execPath, [cli, "path"], {
    env: { ...process.env, DSH_HOME: TMP },
    encoding: "utf8",
  }).trim();
  assert.equal(out, path.join(TMP, "prompt-inject.md"));
});

// --------------------------------------------------------------------- 收尾

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* 临时目录清不掉不影响结论 */
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const failure of failures) console.error(`\n[${failure.label}]\n${failure.error?.stack || failure.error}`);
  process.exitCode = 1;
}
