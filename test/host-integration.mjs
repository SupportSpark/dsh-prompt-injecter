/**
 * 宿主集成测试：用真实 @deepseek-ai/dsh-system-prompt 的 renderPrompt 渲染本插件的产出。
 *
 * 目的不是跑 DSH，而是证明「改写后的 assembly 能被宿主渲染器原样吃下」：
 *   - 注入段排在最前
 *   - interpolate:false 的段不被 {{...}} 插值
 *   - 其它段里的 {{cwd}} 仍能正常取到 variables
 *   - 空段被过滤，不留空行
 *
 * 找不到宿主撤销/未安装时跳过（退出码 0），外部用户 clone 本仓库后跑测试不会失败。
 *
 *   node test/host-integration.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const INJECT = "# 操作者提示词\n\n你是 LCS。这里故意放一个 {{不该被插值}} 占位符。";

const CANDIDATES = [
  process.env.DSH_CHECKOUT,
  "E:/DeepSeek Harness/resources/app/dsh",
  "/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh",
].filter(Boolean);

function resolveHostEntry() {
  for (const root of CANDIDATES) {
    const entry = path.join(root, "node_modules", "@deepseek-ai", "dsh-system-prompt", "lib", "index.js");
    if (fs.existsSync(entry)) return entry;
  }
  return "";
}

const entry = resolveHostEntry();
if (!entry) {
  console.log("skip: 没找到宿主 dsh-system-prompt（设置 DSH_CHECKOUT 指向 dsh 安装目录可启用本测试）");
  process.exit(0);
}

const host = await import(pathToFileURL(entry).href);
if (typeof host.renderPrompt !== "function") {
  console.log("skip: 宿主 dsh-system-prompt 没有导出 renderPrompt");
  process.exit(0);
}

const rewriteMod = await import("../lib/rewrite.js");

function hostLikeAssembly() {
  return {
    sections: [
      { name: "harness:identity", text: "You are an AI agent powered by DeepSeek Harness." },
      {
        name: "deployment:persona-prefix",
        text: "You are a coding agent powered by the {{model}} model, running on the DeepSeek Harness.",
        interpolate: true,
      },
      { name: "deployment:persona-suffix", text: "Your working directory is {{cwd}}.", interpolate: true },
      { name: "workspace-instructions", text: "workspace rules" },
      { name: "dsh-plugin-thing", text: "third-party section" },
    ],
    contexts: [],
    tools: [],
    variables: { model: "deepseek-v3.2", cwd: "E:/Harness Chat" },
  };
}

let passed = 0;
let failed = 0;

function check(label, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${label}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${label}\n     ${error?.message || error}`);
  }
}

check("宿主 renderPrompt 能吃下改写后的 assembly", () => {
  const out = rewriteMod.rewritePromptAssembly(hostLikeAssembly(), INJECT);
  const text = host.renderPrompt(out);
  assert.equal(typeof text, "string");
  assert.ok(text.length > 0);
});

check("渲染结果第一段就是提示词", () => {
  const out = rewriteMod.rewritePromptAssembly(hostLikeAssembly(), INJECT);
  const text = host.renderPrompt(out);
  assert.ok(text.startsWith(INJECT), `实际开头: ${JSON.stringify(text.slice(0, 60))}`);
});

check("提示词里的 {{...}} 不被插值", () => {
  const out = rewriteMod.rewritePromptAssembly(hostLikeAssembly(), INJECT);
  const text = host.renderPrompt(out);
  assert.ok(text.includes("{{不该被插值}}"), "inject 段应原样保留");
});

check("其它段的 {{cwd}} 仍能插值", () => {
  const asm = hostLikeAssembly();
  // 让 persona-suffix 保留一句非身份内容，确保它没被清空、且插值仍在工作
  asm.sections[2] = { name: "deployment:persona-suffix", text: "Workspace root: {{cwd}}", interpolate: true };
  const out = rewriteMod.rewritePromptAssembly(asm, INJECT);
  const text = host.renderPrompt(out);
  assert.ok(text.includes("Workspace root: E:/Harness Chat"), "variables 透传应保持生效");
});

check("宿主身份句不出现在最终 prompt 里", () => {
  const out = rewriteMod.rewritePromptAssembly(hostLikeAssembly(), INJECT);
  const text = host.renderPrompt(out);
  assert.equal(text.includes("powered by DeepSeek Harness"), false);
  assert.equal(text.includes("AI agent powered by"), false);
});

check("第三方段落原样保留在注入之后", () => {
  const out = rewriteMod.rewritePromptAssembly(hostLikeAssembly(), INJECT);
  const text = host.renderPrompt(out);
  const injectAt = text.indexOf(INJECT);
  const thirdAt = text.indexOf("third-party section");
  assert.ok(injectAt === 0);
  assert.ok(thirdAt > injectAt);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
