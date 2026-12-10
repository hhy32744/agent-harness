/**
 * 评测场景专用的文件工具。
 *
 * 题目几乎都会要求"把结果写进某个文件"，而内核原来的 save_markdown 只写 out/，
 * 且只会写 Markdown —— 不够用。这里补四个受限于「本题工作目录」的工具：
 *
 *   write_file     写文本（自动建子目录）
 *   read_file      读回自己写的 / 已下载的文件，便于自查
 *   list_files     看目录里有什么（附件是否已落地）
 *   fetch_to_file  把附件链接下载成本地文件（签名链接只在这一次请求里用，不进日志）
 *
 * 安全边界和 Scope 的定位一致：只做判定与约束，不越权。所有路径都必须落在 cwd 内，
 * `..` 与绝对路径逃逸一律拒绝 —— 评测机是临时目录，但 agent 不该有能力写出去。
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolDefinition } from "../tools/types";

export interface Artifact {
  /** 绝对路径 */
  path: string;
  /** 字节数 */
  bytes: number;
  /** 写文件的工具名，便于排查 */
  via: string;
}

export interface BenchToolOptions {
  cwd: string;
  /** 文件落地时回调，runner 用它生成 outputs */
  onArtifact?: (artifact: Artifact & { text?: string }) => void;
  fetchImpl?: typeof fetch;
}

const MAX_READ_BYTES = 400_000;
const MAX_DOWNLOAD_BYTES = 24 * 1024 * 1024;

/** 把工具参数里的路径钉死在工作目录内；返回 null 表示越界 */
export function resolveInside(cwd: string, input: string): string | null {
  if (!input || input.trim() === "") return null;
  const raw = input.trim();
  if (raw.includes("\0")) return null;
  const root = resolve(cwd);
  const target = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  if (target === root) return root;
  if (!target.startsWith(root + sep)) return null;
  return target;
}

export function createBenchTools(options: BenchToolOptions): ToolDefinition[] {
  const cwd = resolve(options.cwd);

  const writeFileTool: ToolDefinition = {
    name: "write_file",
    description:
      "把文本写入本题工作目录下的文件（自动创建子目录）。path 用相对路径，例如 answer.txt 或 reports/summary.md。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对本题工作目录的文件路径" },
        text: { type: "string", description: "写入的完整文本内容" },
      },
      required: ["path", "text"],
      additionalProperties: false,
    },
    run(input) {
      const rel = typeof input.path === "string" ? input.path : "";
      const text = typeof input.text === "string" ? input.text : String(input.text ?? "");
      const target = resolveInside(cwd, rel);
      if (!target) return { content: `[scope] 拒绝写入 ${rel}：路径必须落在本题工作目录内`, isError: true };
      if (target === cwd) return { content: `[scope] 拒绝写入目录本身：${rel}`, isError: true };

      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text, "utf8");
      const bytes = Buffer.byteLength(text, "utf8");
      options.onArtifact?.({ path: target, bytes, via: "write_file", text });
      return {
        content: JSON.stringify({ path: relative(cwd, target).split(sep).join("/"), bytes }),
      };
    },
  };

  const readFileTool: ToolDefinition = {
    name: "read_file",
    description: "读取本题工作目录内的文本文件（最多约 40 万字节），用于核对刚写入或下载的内容。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对本题工作目录的文件路径" },
        max_bytes: { type: "number", description: "最多读取多少字节，默认 400000" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    run(input) {
      const rel = typeof input.path === "string" ? input.path : "";
      const target = resolveInside(cwd, rel);
      if (!target) return { content: `[scope] 拒绝读取 ${rel}：路径必须落在本题工作目录内`, isError: true };

      let stat;
      try {
        stat = statSync(target);
      } catch {
        return { content: `[error] 文件不存在：${rel}`, isError: true };
      }
      if (!stat.isFile()) return { content: `[error] 不是普通文件：${rel}`, isError: true };

      const limit = Math.min(
        typeof input.max_bytes === "number" && input.max_bytes > 0 ? Math.floor(input.max_bytes) : MAX_READ_BYTES,
        MAX_READ_BYTES,
      );
      const buf = readFileSync(target).subarray(0, limit);
      if (buf.includes(0)) {
        return { content: `[error] ${rel} 看起来是二进制文件（${stat.size} 字节），无法按文本读取`, isError: true };
      }
      const text = buf.toString("utf8");
      const truncated = stat.size > limit ? `\n...[已截断，文件共 ${stat.size} 字节]` : "";
      return { content: text + truncated };
    },
  };

  const listFilesTool: ToolDefinition = {
    name: "list_files",
    description: "列出本题工作目录下的文件（最多两层、200 条），确认哪些附件已经下载到本地。",
    parameters: {
      type: "object",
      properties: {
        dir: { type: "string", description: "相对路径，默认当前目录" },
      },
      required: [],
      additionalProperties: false,
    },
    run(input) {
      const rel = typeof input.dir === "string" && input.dir.trim() ? input.dir : ".";
      const target = resolveInside(cwd, rel);
      if (!target) return { content: `[scope] 拒绝列出 ${rel}：路径必须落在本题工作目录内`, isError: true };

      const out: Array<{ path: string; bytes: number }> = [];
      const walk = (dir: string, depth: number): void => {
        if (depth > 2 || out.length >= 200) return;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          const full = resolve(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full, depth + 1);
          } else if (entry.isFile()) {
            let bytes = 0;
            try {
              bytes = statSync(full).size;
            } catch {
              bytes = 0;
            }
            out.push({ path: relative(cwd, full).split(sep).join("/"), bytes });
            if (out.length >= 200) return;
          }
        }
      };
      walk(target, 0);
      return { content: JSON.stringify({ cwd, files: out }) };
    },
  };

  const fetchToFileTool: ToolDefinition = {
    name: "fetch_to_file",
    description:
      "把提示词里的附件链接下载到本题工作目录（二进制也支持），返回本地路径与字节数。CSV/Excel/PDF 等文件先下载再 read_file 或交给写文件工具整理。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "附件的原始链接" },
        path: { type: "string", description: "保存到工作目录的相对路径，例如 items.csv" },
      },
      required: ["url", "path"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      const url = typeof input.url === "string" ? input.url.trim() : "";
      const rel = typeof input.path === "string" && input.path.trim() ? input.path : defaultNameFromUrl(url);
      if (!/^https?:\/\//i.test(url)) {
        return { content: `[error] 只支持 http/https 链接，收到 ${url.slice(0, 80)}`, isError: true };
      }
      const target = resolveInside(cwd, rel);
      if (!target) return { content: `[scope] 拒绝写入 ${rel}：路径必须落在本题工作目录内`, isError: true };

      const doFetch = options.fetchImpl ?? fetch;
      const resp = await doFetch(url, { signal: ctx.signal, redirect: "follow" });
      if (!resp.ok) {
        return { content: `[error] 下载失败 HTTP ${resp.status} ${resp.statusText}：${url.slice(0, 120)}`, isError: true };
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
        return {
          content: `[error] 文件过大（${buf.byteLength} 字节），上限 ${MAX_DOWNLOAD_BYTES} 字节`,
          isError: true,
        };
      }

      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, buf);
      options.onArtifact?.({ path: target, bytes: buf.byteLength, via: "fetch_to_file" });
      return {
        content: JSON.stringify({
          path: relative(cwd, target).split(sep).join("/"),
          bytes: buf.byteLength,
          content_type: resp.headers.get("content-type") ?? "unknown",
        }),
      };
    },
  };

  return [writeFileTool, readFileTool, listFilesTool, fetchToFileTool];
}

/** URL -> 一个安全的默认文件名；推不出来就用 download.bin */
export function defaultNameFromUrl(url: string): string {
  try {
    const name = basename(new URL(url).pathname);
    const clean = name.replace(/[^\w.\-]+/g, "_").replace(/^\.+/, "");
    return clean && clean !== "_" ? clean : "download.bin";
  } catch {
    return "download.bin";
  }
}
