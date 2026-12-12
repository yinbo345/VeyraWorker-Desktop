import { promises as fs } from "node:fs";
import path from "node:path";
import { IGNORED_ENTRY_NAMES } from "./paths.js";
import { truncateToTokens } from "./tool-budget.js";

/**
 * 仓库结构概览（repo map）：目录 + 每个源文件的顶层符号名。
 *
 * 目的：让模型在动手前先拿到「这个仓库大概长什么样」，而不是靠 grep 盲猜。
 * 只做轻量正则提取顶层声明，不依赖 LSP / 嵌入；输出按 token 预算截断，
 * 每会话只注入一次（见 runtime 的 ensureRepoMapContext）。
 */

const MAX_DEFAULT_FILES = 240;
const MAX_DEFAULT_TOKENS = 1200;
const MAX_FILE_BYTES = 160_000;
const MAX_LINES_SCAN = 4_000;
const MAX_SYMBOLS_PER_FILE = 16;
const MAX_DEPTH = 6;

const SOURCE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "cs",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "rb",
  "php",
  "swift",
  "scala",
  "lua",
  "vue",
  "svelte",
]);

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** 从源码文本里提取顶层符号名（尽力而为，识别不出就返回空）。 */
function topLevelSymbols(ext: string, content: string): string[] {
  const out: string[] = [];
  const push = (name: string) => {
    if (name && !out.includes(name) && out.length < MAX_SYMBOLS_PER_FILE) out.push(name);
  };
  const lines = content.split(/\r?\n/, MAX_LINES_SCAN);
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line) continue;
    let name = "";
    if (ext === "ts" || ext === "tsx" || ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") {
      const decl = line.match(
        /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|interface|type|enum|function|namespace|module)\s+([A-Za-z_$][\w$]*)/,
      );
      const variable = line.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/);
      name = decl?.[1] ?? variable?.[1] ?? "";
    } else if (ext === "py") {
      name = line.match(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/)?.[1] ?? "";
    } else if (ext === "go") {
      name = line.match(/^(?:type|func)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/)?.[1] ?? "";
    } else if (ext === "rs") {
      name =
        line.match(
          /^(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:unsafe\s+)?(?:async\s+)?(?:fn|struct|enum|trait|mod|type|union)\s+([A-Za-z_]\w*)/,
        )?.[1] ?? "";
    } else if (ext === "java" || ext === "kt" || ext === "kts" || ext === "cs" || ext === "scala") {
      name =
        line.match(
          /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|data|open|partial|record)\s+)*\b(?:class|interface|enum|object|struct|record|fun|void)\s+([A-Za-z_]\w*)/,
        )?.[1] ?? "";
    } else if (ext === "rb" || ext === "php") {
      name = line.match(/^\s*(?:class|module|def|function)\s+([A-Za-z_]\w*)/)?.[1] ?? "";
    } else if (ext === "c" || ext === "h" || ext === "cc" || ext === "cpp" || ext === "hpp") {
      name = line.match(/^(?:typedef\s+)?(?:class|struct|enum|namespace|union)\s+([A-Za-z_]\w*)/)?.[1] ?? "";
    } else if (ext === "swift") {
      name =
        line.match(
          /^(?:(?:public|private|internal|open)\s+)?(?:class|struct|enum|protocol|extension|func)\s+([A-Za-z_]\w*)/,
        )?.[1] ?? "";
    } else if (ext === "vue" || ext === "svelte") {
      name =
        line.match(
          /^(?:export\s+)?(?:class|interface|type|function|const|let)\s+([A-Za-z_$][\w$]*)/,
        )?.[1] ?? "";
    }
    if (name) push(name);
  }
  return out;
}

async function collectSourceFiles(root: string, maxFiles: number): Promise<string[]> {
  const files: string[] = [];
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (files.length >= maxFiles || depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (entry.name.startsWith(".") || IGNORED_ENTRY_NAMES.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).replace(/^\./, "").toLowerCase();
      if (SOURCE_EXTS.has(ext)) files.push(full);
    }
  };
  await visit(root, 0);
  return files;
}

/**
 * 生成紧凑的 repo map。返回 null 表示没有可用内容（目录不存在/没有源文件）。
 * 只看顶层符号，不展开函数体；输出按 token 预算截断。
 */
export async function buildRepoMap(
  workspace: string,
  options: { maxFiles?: number; maxTokens?: number } = {},
): Promise<string | null> {
  const maxFiles = clampInt(options.maxFiles ?? MAX_DEFAULT_FILES, 20, 1000);
  const maxTokens = clampInt(options.maxTokens ?? MAX_DEFAULT_TOKENS, 200, 4000);
  let stat;
  try {
    stat = await fs.stat(workspace);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;

  const files = await collectSourceFiles(workspace, maxFiles);
  if (!files.length) return null;

  const byDir = new Map<string, string[]>();
  for (const full of files) {
    const rel = path.relative(workspace, full).split(path.sep).join("/");
    const dir = path.posix.dirname(rel);
    const key = dir === "." ? "./" : `${dir}/`;
    let symbols: string[] = [];
    try {
      const buffer = await fs.readFile(full);
      const text = buffer.subarray(0, MAX_FILE_BYTES).toString("utf8");
      symbols = topLevelSymbols(path.extname(full).replace(/^\./, "").toLowerCase(), text);
    } catch {
      symbols = [];
    }
    const line = symbols.length ? `${rel} — ${symbols.join(", ")}` : rel;
    const bucket = byDir.get(key) ?? [];
    bucket.push(line);
    byDir.set(key, bucket);
  }

  const lines: string[] = [];
  for (const [dir, entries] of [...byDir.entries()].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    lines.push(`${dir}`);
    for (const entry of entries) lines.push(`  ${entry}`);
  }
  const truncated = truncateToTokens(lines.join("\n"), maxTokens, {
    note: () =>
      "... [repo map truncated; pass a narrower path or use grep/glob to inspect the rest]",
  });
  const capped =
    files.length >= maxFiles ? `\n[repo map capped at ${maxFiles} source files]` : "";
  return `${truncated.text}${capped}`;
}
