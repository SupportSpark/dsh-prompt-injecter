/**
 * 主目录定位 + 提示词文件读写。
 *
 * 提示器只依赖一个文件：$DSH_HOME/prompt-inject.md。
 * 这里负责把「哪个目录算 DSH_HOME」和「怎么安全读写这个文件」定死，
 * 上层（rewrite / index）不再碰 fs。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const INJECT_FILENAME = "prompt-inject.md";
export const LOG_FILENAME = "dsh-prompt-injecter.log";

/** 判定目录里是否已经有 harness 数据，避免把空壳目录当主目录。 */
function isDir(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

const HOME_MARKERS = ["sessions", "profiles", "storages", "cordis.yml", "cordis.patch.yml", "prompt-inject.md"];

function hasHarnessData(dir) {
  if (!isDir(dir)) return false;
  for (const marker of HOME_MARKERS) {
    try {
      if (fs.existsSync(path.join(dir, marker))) return true;
    } catch {
      /* 无权限当作没有 */
    }
  }
  return false;
}

/** 桌面端把主目录放在平台数据目录下时，这里列出来。 */
function platformHomes(env, home) {
  const out = [];
  if (process.platform === "win32") {
    const appdata = env.APPDATA || path.join(home, "AppData", "Roaming");
    const localapp = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    out.push(path.join(appdata, "DeepSeek Harness", "dsh-home"));
    out.push(path.join(localapp, "DeepSeek Harness", "dsh-home"));
  } else if (process.platform === "darwin") {
    out.push(path.join(home, "Library", "Application Support", "DeepSeek Harness", "dsh-home"));
  }
  return out;
}

/**
 * DSH_HOME 环境变量优先；否则在平台数据目录与 ~/.dsh 之间挑第一个带 harness 数据的。
 * 都不可用时退回 ~/.dsh（首次启动会自己建出来）。
 */
export function findDshHome(env = process.env) {
  const fromEnv = String(env.DSH_HOME || "").trim();
  if (fromEnv) return path.normalize(fromEnv);
  const home = os.homedir();
  const candidates = [...platformHomes(env, home), path.join(home, ".dsh")];
  const withData = candidates.find((candidate) => hasHarnessData(candidate));
  if (withData) return path.normalize(withData);
  const existing = candidates.find((candidate) => isDir(candidate));
  return path.normalize(existing || path.join(home, ".dsh"));
}

/** 提示词文件路径。配置里给绝对路径时直接用。 */
export function injectFilePath(home, filename = INJECT_FILENAME) {
  const name = String(filename || INJECT_FILENAME).trim() || INJECT_FILENAME;
  return path.isAbsolute(name) ? name : path.join(home, name);
}

/** 原样读文本；不存在/不可读返回空串。BOM 去掉，换行不动。 */
export function readTextFile(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return "";
  }
}

/** 轻量指纹，用来判断文件是否被改过。文件缺失时返回 "missing"。 */
export function fileSignature(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

/** 同目录临时文件 + rename，半写坏的提示词不会被打进 system prompt。 */
export function atomicWriteFile(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, String(text ?? ""), "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * 把内置模板落到 prompt-inject.md。
 * 默认只补「缺失或空文件」，用户改过的正文不动。
 */
export function seedInjectFile(home, template, options = {}) {
  const filePath = injectFilePath(home, options.filename);
  const exists = fs.existsSync(filePath);
  if (exists && options.overwrite !== true) {
    const current = readTextFile(filePath);
    if (current.trim()) return { action: "kept", path: filePath, reason: "file already has content" };
  }
  const body = String(template || "");
  if (!body.trim()) return { action: "noop", path: filePath, reason: "bundled template is empty" };
  atomicWriteFile(filePath, body);
  return { action: exists ? "overwritten" : "created", path: filePath, reason: "" };
}
