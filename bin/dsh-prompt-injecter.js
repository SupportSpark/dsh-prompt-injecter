#!/usr/bin/env node
/**
 * dsh-prompt-injecter CLI —— 不开 DSH 也能改提示词、看状态。
 *
 *   dsh-prompt-injecter status
 *   dsh-prompt-injecter path
 *   dsh-prompt-injecter print
 *   dsh-prompt-injecter seed [--force]
 *   dsh-prompt-injecter set <文件路径|->     # "-" 表示从 stdin 读
 *   dsh-prompt-injecter check                # 检查是否和 dsh-purge 撞车
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  INJECT_FILENAME,
  atomicWriteFile,
  fileSignature,
  findDshHome,
  injectFilePath,
  readTextFile,
  seedInjectFile,
} from "../lib/home.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(HERE, "..", "lib", "default-inject.md");

function usage() {
  return [
    "dsh-prompt-injecter —— DeepSeek Harness 提示器 CLI",
    "",
    "  status              当前主目录、提示词文件、字节数、指纹",
    "  path                打印提示词文件绝对路径",
    "  print               打印提示词全文",
    "  seed [--force]      写入内置模板（默认不覆盖已有正文）",
    "  set <文件|->        用文件内容或 stdin 覆盖提示词",
    "  check               检查是否与 dsh-purge 同时启用（会双注入）",
    "",
    "环境变量 DSH_HOME 优先；未设置时自动探测。",
  ].join("\n");
}

function describe() {
  const home = findDshHome();
  const filePath = injectFilePath(home, INJECT_FILENAME);
  const exists = fs.existsSync(filePath);
  const text = exists ? readTextFile(filePath) : "";
  const bundled = readTextFile(TEMPLATE);
  return { home, filePath, exists, text, bundled };
}

function cmdStatus() {
  const { home, filePath, exists, text, bundled } = describe();
  const lines = [
    `主目录: ${home}`,
    `提示词文件: ${filePath}`,
    `文件状态: ${exists ? `存在（${Buffer.byteLength(text, "utf8")} 字节，指纹 ${fileSignature(filePath)}）` : "不存在（插件启动时会写入内置模板）"}`,
    `内置模板: ${bundled.trim() ? `${Buffer.byteLength(bundled, "utf8")} 字节` : "缺失"}`,
  ];
  if (exists && text.trim()) {
    const head = text.trim().split(/\r?\n/).slice(0, 3).join("\n");
    lines.push("", "正文前 3 行:", head);
  }
  console.log(lines.join("\n"));
}

function cmdCheck() {
  const { home } = describe();
  const findings = [];
  // dsh-purge 会把状态放在 $DSH_HOME/dsh-purge，并把自身列进 profile 的 bundles
  const purgeState = path.join(home, "dsh-purge");
  const purgeInstalled = fs.existsSync(purgeState);
  if (purgeInstalled) findings.push(`发现 dsh-purge 状态目录: ${purgeState}`);
  const profileRoot = path.join(home, "profiles");
  let bundles = [];
  try {
    for (const name of fs.readdirSync(profileRoot)) {
      const pkgPath = path.join(profileRoot, name, "package.json");
      let pkg = null;
      try {
        pkg = JSON.parse(readTextFile(pkgPath));
      } catch {
        continue;
      }
      const list = pkg?.dsh?.profile?.bundles;
      if (Array.isArray(list) && list.includes("dsh-purge")) {
        bundles.push(path.join(profileRoot, name));
      }
    }
  } catch {
    /* 没有 profiles 目录 */
  }
  if (bundles.length) findings.push(`以下 profile 启用了 dsh-purge: ${bundles.join(", ")}`);
  if (findings.length === 0) {
    console.log("没有发现 dsh-purge。提示器可以独占注入。");
    return;
  }
  console.log(findings.join("\n"));
  console.log(
    [
      "",
      "两者都会改写 system prompt，同时启用会把同一份提示词注入两遍（通常不致命，但会浪费 token、也可能叠出两套身份句）。",
      "建议二选一：",
      "  · 用 dsh-purge 时把本插件的 enabled 设为 false；",
      "  · 或者从 profile 的 dsh.profile.bundles 里移除 dsh-purge。",
    ].join("\n"),
  );
}

function cmdPrint() {
  const { filePath, text } = describe();
  if (!text.trim()) {
    console.error(`提示词为空或文件不存在: ${filePath}`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function cmdSeed(args) {
  const { home, bundled } = describe();
  const force = args.includes("--force");
  const result = seedInjectFile(home, bundled, { overwrite: force });
  console.log(`seed=${result.action} ${result.path}${result.reason ? `（${result.reason}）` : ""}`);
}

async function cmdSet(args) {
  const source = args[0];
  if (!source) {
    console.error("用法: dsh-prompt-injecter set <文件路径|->");
    process.exitCode = 1;
    return;
  }
  const { home } = describe();
  const filePath = injectFilePath(home, INJECT_FILENAME);
  let text = "";
  if (source === "-") {
    text = await new Promise((resolve, reject) => {
      const chunks = [];
      process.stdin.on("data", (chunk) => chunks.push(chunk));
      process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      process.stdin.on("error", reject);
    });
  } else {
    const abs = path.resolve(source);
    if (!fs.existsSync(abs)) {
      console.error(`文件不存在: ${abs}`);
      process.exitCode = 1;
      return;
    }
    text = readTextFile(abs);
  }
  if (!text.trim()) {
    console.error("内容为空，未写入。");
    process.exitCode = 1;
    return;
  }
  atomicWriteFile(filePath, text);
  console.log(`已写入 ${filePath}（${Buffer.byteLength(text, "utf8")} 字节，下一轮生效）`);
}

const [command = "status", ...rest] = process.argv.slice(2);

switch (command) {
  case "-h":
  case "--help":
  case "help":
    console.log(usage());
    break;
  case "status":
    cmdStatus();
    break;
  case "path":
    console.log(describe().filePath);
    break;
  case "print":
    cmdPrint();
    break;
  case "seed":
    cmdSeed(rest);
    break;
  case "set":
    await cmdSet(rest);
    break;
  case "check":
    cmdCheck();
    break;
  default:
    console.error(`未知命令: ${command}\n`);
    console.error(usage());
    process.exitCode = 1;
}
