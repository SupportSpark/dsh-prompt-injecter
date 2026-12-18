/**
 * 真实宿主集成测试：直接加载本机 DSH 的 Cordis、SystemPrompt、renderPrompt。
 *
 * DSH 0.3.x 的桌面端在 app.asar 内；普通 node 读不到 ASAR，因此需要运行在
 * 宿主自带的 Electron Node 上（ELECTRON_RUN_AS_NODE=1）。也可以给 DSH_CHECKOUT
 * 指向一个已构建的 dsh 包根目录。找不到宿主时跳过（退出码 0）。
 *
 *   "$DSH_NODE_EXECUTABLE" test/host-integration.mjs
 *
 * 覆盖：官方 section 注册、增量安全清理、真实渲染与插值、热更新、子代理、
 * 完整提示词优先、以及曾经提交章节的撤回更新。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROMPT = "# 操作者提示词\n\n你是 LCS。这里故意放一个 {{不该被插值}} 占位符。";

function candidateRoots() {
  const roots = [];
  if (process.env.DSH_CHECKOUT) roots.push(path.resolve(process.env.DSH_CHECKOUT));
  if (process.env.DSH_INSTALL_DIR) {
    // <root>/node_modules/@deepseek-ai/dsh -> <root>
    roots.push(path.dirname(path.dirname(path.dirname(path.resolve(process.env.DSH_INSTALL_DIR)))));
  }
  roots.push("/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh");
  return [...new Set(roots)];
}

function resolveHostEntry() {
  for (const root of candidateRoots()) {
    try {
      const entry = path.join(root, "node_modules", "@deepseek-ai", "dsh-system-prompt", "lib", "index.js");
      if (fs.existsSync(entry)) return { root, entry };
    } catch {
      /* 继续尝试其它候选 */
    }
  }
  return null;
}

const located = resolveHostEntry();
if (!located) {
  console.log("skip: 没找到宿主 dsh-system-prompt（设置 DSH_CHECKOUT 指向 dsh 包根目录可启用本测试）");
  process.exit(0);
}
if (located.entry.toLowerCase().includes(".asar") && !process.versions.electron) {
  console.log("skip: 桌面端宿主在 app.asar 内，请用 DSH_NODE_EXECUTABLE（ELECTRON_RUN_AS_NODE=1）运行本测试");
  process.exit(0);
}

const cordis = await import(pathToFileURL(path.join(located.root, "node_modules", "@deepseek-ai", "cordis", "lib", "index.js")).href);
const host = await import(pathToFileURL(located.entry).href);
if (typeof host.SystemPrompt !== "function" || typeof host.renderPrompt !== "function") {
  console.log("skip: 当前宿主没有导出 SystemPrompt / renderPrompt（可能是很旧的 DSH）");
  process.exit(0);
}

const plugin = await import(pathToFileURL(path.resolve(HERE, "..", "lib", "index.js")).href);
const guard = await import(pathToFileURL(path.resolve(HERE, "..", "lib", "guard.js")).href);
const { Context } = cordis;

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

async function withHarness(options, body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dpi-host-"));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const promptText = options.promptText ?? PROMPT;
  fs.writeFileSync(path.join(home, "prompt-inject.md"), promptText, "utf8");

  const ctx = new Context();
  const projection = {
    state: { sections: [], needsRebuild: false, complete: false },
  };
  ctx.provide("sessionProjections", {
    register: async () => ({ stateOf: () => projection.state }),
  });
  await ctx.plugin(host.SystemPrompt, {
    includeHarnessIdentity: true,
    personaPrefix: "",
    personaSuffix: "",
    ...(options.systemConfig || {}),
  });

  let applied;
  try {
    applied = plugin.apply(ctx, {
      logFile: "",
      registerTools: false,
      registerCommand: false,
      fileCacheMs: 200,
      ...(options.config || {}),
    });
    await body({ ctx, home, projection, applied });
  } finally {
    try {
      await ctx.fiber.dispose();
    } catch {
      /* 测试收尾失败不掩盖断言错误 */
    }
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      /* 临时目录清不掉不影响结论 */
    }
  }
}

const sectionByName = (assembly, name) => assembly.sections.find((section) => section.name === name);
const renderText = (assembly) => host.renderPrompt(assembly);

let hostVersion = "unknown";
try {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(located.root, "node_modules", "@deepseek-ai", "dsh-system-prompt", "package.json"), "utf8"),
  );
  hostVersion = manifest.version;
} catch {
  /* 仅用于诊断输出 */
}
console.log(`host: ${path.join(located.root, "node_modules", "@deepseek-ai", "dsh-system-prompt")} (dsh-system-prompt ${hostVersion})`);

await check("registry: 现代宿主走官方 systemPrompt.section，不包装 assemble", async () => {
  await withHarness({}, async ({ ctx, applied }) => {
    assert.equal(applied.transport, "registry");
    assert.equal(applied.stats.transport, "registry");
    assert.equal(applied.stats.guardMounts, 0);
    assert.equal(guard.hasAssembleGuard(ctx.systemPrompt), false);
  });
});

await check("registry: 提示词排在宿主身份之前，且不被插值", async () => {
  await withHarness({}, async ({ ctx, applied }) => {
    const assembly = await ctx.systemPrompt.assemble({});
    const first = assembly.sections[0];
    assert.equal(first.name, "dsh-prompt-injecter");
    assert.equal(first.order, -100000);
    assert.equal(first.interpolate, false);
    assert.equal(first.text.trim(), PROMPT);

    const text = renderText(assembly);
    assert.ok(text.startsWith(PROMPT), `实际开头: ${JSON.stringify(text.slice(0, 100))}`);
    assert.ok(text.includes("{{不该被插值}}"));
    assert.equal(text.includes("You are an AI agent powered by DeepSeek Harness."), false);
    assert.ok(applied.stats.rewrites >= 1);
    assert.equal(applied.stats.lastMode, "registry");
  });
});

await check("registry: 身份章节保留为空以支持增量撤回；其它段与变量照常渲染", async () => {
  await withHarness(
    {
      systemConfig: {
        personaPrefix: "You are an AI agent powered by DeepSeek Harness.",
        personaSuffix: "Workspace root: {{cwd}}",
      },
    },
    async ({ ctx }) => {
      ctx.systemPrompt.variable("cwd", () => "E:/Harness Chat");
      ctx.systemPrompt.section({
        name: "third-party:rules",
        order: 2500,
        text: "Third-party intro. You are an AI agent powered by DeepSeek Harness. Keep workspace rules.",
      });

      const assembly = await ctx.systemPrompt.assemble({});
      const identity = sectionByName(assembly, "harness:identity");
      assert.ok(identity, "harness:identity 应保留占位，而不是从 sections 中删掉");
      assert.equal(identity.text, "");
      assert.equal(identity.order, -1000);
      assert.ok(sectionByName(assembly, "deployment:persona-prefix"), "persona-prefix 源仍须保留");
      assert.equal(sectionByName(assembly, "deployment:persona-prefix").text, "");
      assert.ok(sectionByName(assembly, "deployment:persona-suffix"));

      const text = renderText(assembly);
      assert.equal(text.includes("powered by DeepSeek Harness"), false);
      assert.ok(text.includes("Third-party intro. Keep workspace rules."));
      assert.ok(text.includes("Workspace root: E:/Harness Chat"));
      assert.ok(text.startsWith(PROMPT));
    },
  );
});

await check("hot reload: 修改提示词文件后下一轮装配使用新正文", async () => {
  await withHarness({ config: { fileCacheMs: 200 }, promptText: "# 第一版\n\n只出现第一版标记。" }, async ({ ctx, home, applied }) => {
    const first = renderText(await ctx.systemPrompt.assemble({}));
    assert.ok(first.includes("只出现第一版标记"));

    await new Promise((resolve) => setTimeout(resolve, 280));
    fs.writeFileSync(path.join(home, "prompt-inject.md"), "# 第二版\n\n只出现第二版标记。", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 280));

    const second = renderText(await ctx.systemPrompt.assemble({}));
    assert.ok(second.includes("只出现第二版标记"), "应读到新内容");
    assert.equal(second.includes("第一版标记"), false);
    assert.ok(applied.stats.rewrites >= 2);
  });
});

await check("children: 默认让子代理继承同一份提示词", async () => {
  await withHarness({}, async ({ ctx }) => {
    const child = { session: { header: { origin: "subagent", delegationDepth: 1 } } };
    const assembly = await ctx.systemPrompt.assemble(child);
    assert.equal(sectionByName(assembly, "dsh-prompt-injecter").text.trim(), PROMPT);
    assert.ok(renderText(assembly).startsWith(PROMPT));
  });
});

await check("children: injectForChildAgents=false 时子代理章节为空、父代理仍有提示词", async () => {
  await withHarness({ config: { injectForChildAgents: false } }, async ({ ctx }) => {
    const root = await ctx.systemPrompt.assemble({});
    assert.ok(renderText(root).startsWith(PROMPT));

    const child = { session: { header: { origin: "subagent", delegationDepth: 1 } } };
    const childAssembly = await ctx.systemPrompt.assemble(child);
    const own = sectionByName(childAssembly, "dsh-prompt-injecter");
    assert.ok(own, "关闭子代理继承时应保留空章节，而不是省略");
    assert.equal(own.text, "");
    assert.equal(renderText(childAssembly).includes("操作者提示词"), false);
  });
});

await check("complete: 宿主完整提示词优先，不抛错、不伪报已注入", async () => {
  await withHarness({}, async ({ ctx, applied }) => {
    ctx.systemPrompt.section({
      name: "third-party:complete",
      order: 500,
      text: "ONLY THIS COMPLETE PROMPT APPLIES",
      interpolate: false,
      complete: true,
    });
    const assembly = await ctx.systemPrompt.assemble({});
    assert.equal(assembly.sections.length, 1);
    assert.equal(assembly.sections[0].name, "third-party:complete");
    assert.equal(renderText(assembly), "ONLY THIS COMPLETE PROMPT APPLIES");
    assert.equal(applied.stats.rewrites, 0);
    assert.equal(applied.stats.completeSkips, 1);
    assert.equal(applied.stats.lastMode, "registry:complete-skipped");
  });
});

await check("incremental: 已提交的 harness:identity 收到撤回更新而不是继续残留", async () => {
  await withHarness({ promptText: "NEW OPERATOR PROMPT" }, async ({ ctx, projection }) => {
    const session = { surface: { nodes: [{}] } };
    projection.state = {
      sections: [
        { name: "harness:identity", order: -1000, text: "You are an AI agent powered by DeepSeek Harness.", complete: false },
      ],
      needsRebuild: false,
      complete: false,
    };
    const assembly = await ctx.systemPrompt.assemble({ session });
    const updates = assembly.systemUpdates(false);
    assert.ok(updates.length >= 1, "应该有系统更新");
    const update = updates[0];
    const texts = update.message.content.map((block) => block.text);
    assert.ok(texts.includes("NEW OPERATOR PROMPT"));
    assert.ok(texts.includes("The earlier instructions from harness:identity no longer apply."));
    const sources = update.message.source.sections;
    const identity = sources.find((section) => section.name === "harness:identity");
    assert.ok(identity, "identity 源仍被跟踪，才能撤回");
    assert.equal(typeof identity.contentIndex, "number");
    assert.equal(texts[identity.contentIndex], "");
    assert.ok(Array.isArray(identity.noticeIndex));
  });
});

await check("incremental: 已提交的提示词在子代理禁用继承时产生空章节撤回更新", async () => {
  await withHarness({ config: { injectForChildAgents: false }, promptText: "PARENT ONLY PROMPT" }, async ({ ctx, projection }) => {
    const session = { header: { origin: "subagent", delegationDepth: 1 }, surface: { nodes: [{}] } };
    projection.state = {
      sections: [
        { name: "dsh-prompt-injecter", order: -100000, text: "PARENT ONLY PROMPT", complete: false },
      ],
      needsRebuild: false,
      complete: false,
    };
    const assembly = await ctx.systemPrompt.assemble({ session });
    const own = sectionByName(assembly, "dsh-prompt-injecter");
    assert.ok(own);
    assert.equal(own.text, "");
    const updates = assembly.systemUpdates(false);
    assert.ok(updates.length >= 1);
    const update = updates[0];
    const texts = update.message.content.map((block) => block.text);
    assert.ok(texts.includes("The earlier instructions from dsh-prompt-injecter no longer apply."));
    const source = update.message.source.sections.find((section) => section.name === "dsh-prompt-injecter");
    assert.ok(source && Array.isArray(source.noticeIndex));
    assert.equal(texts[source.contentIndex], "");
  });
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const failure of failures) console.error(`\n[${failure.label}]\n${failure.error?.stack || failure.error}`);
  process.exitCode = 1;
}
