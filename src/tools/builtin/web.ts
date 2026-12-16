/**
 * 爬虫场景的三个基础工具。
 * 刻意做小：抓页面、抽链接、落盘。复杂能力（渲染、分页、去重）
 * 应该在 agent 层组合，而不是继续往内核的工具里堆。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import type { ToolDefinition } from "../types";
import { htmlToText } from "./html";
import { readNumber as num, readString as str, stripTags } from "./params";

const USER_AGENT = "agent-harness/0.1 (+crawler agent)";
const MAX_BYTES = 512 * 1024;
/** 正文默认回填多少字符：12k 字符 ≈ 4k token，够读完一篇新闻稿又不至于把上下文撑爆 */
const DEFAULT_TEXT_CHARS = 12_000;
const MAX_TEXT_CHARS = 40_000;

/** 抓取一个 URL，返回 JSON 字符串（状态码 / 体积 / 正文）。工具名 web_fetch 对应验收清单里的「web-fetch」。 */
export const fetchUrlTool: ToolDefinition = {
  name: "web_fetch",
  description:
    "抓取一个 http/https 页面，默认返回**正文纯文本**（去掉脚本/样式/导航），JSON：{url,status,contentType,bytes,chars,truncated,text}。" +
    "需要原始 HTML（例如交给 extract_links）时传 raw=true，此时返回 {...,html}。" +
    "只能访问作用域白名单内的主机；重定向后的最终主机同样受白名单约束。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "绝对 URL，例如 https://example.com/" },
      maxBytes: {
        type: "number",
        description: "回填给模型的最大长度：text 模式按字符计（默认 12000，上限 40000），raw 模式按字节计（默认 524288）",
      },
      raw: { type: "boolean", description: "true 时返回原始 HTML，默认 false 返回正文纯文本" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  async run(input, ctx) {
    const rawUrl = str(input, "url");
    const verdict = ctx.scope.canFetchUrl(rawUrl);
    if (!verdict.allowed) return { content: `[scope] ${verdict.reason}`, isError: true };

    const limit = Math.min(num(input, "maxBytes", MAX_BYTES), MAX_BYTES);
    const started = Date.now();
    // 必须用上下文里的 fetch：评测环境里它走平台代理，直连会被判「无法验证 HTTPS 连接」
    const doFetch = ctx.fetch ?? fetch;
    const resp = await doFetch(rawUrl, {
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
      signal: ctx.signal,
      redirect: "follow",
    });

    // 关键防御：跳转后的主机也必须过白名单，否则 302 就能绕过 scope
    const finalUrl = new URL(resp.url || rawUrl);
    const finalVerdict = ctx.scope.canFetchUrl(finalUrl.toString());
    if (!finalVerdict.allowed) {
      return { content: `[scope] 重定向到 ${finalUrl.hostname} 被拒绝：${finalVerdict.reason}`, isError: true };
    }

    const buf = Buffer.from(await resp.arrayBuffer());
    const contentType = resp.headers.get("content-type") ?? "";
    // 默认只回填正文：整页 HTML 是评测里最大的 token 浪费源（一页 20 万字节 ≈ 5 万 token）
    if (!wantsRaw(input) && looksLikeHtml(contentType, buf)) {
      const text = htmlToText(buf.toString("utf8"));
      const charLimit = Math.min(num(input, "maxBytes", DEFAULT_TEXT_CHARS), MAX_TEXT_CHARS);
      const clipped = text.length > charLimit;
      ctx.logger("fetch.done", {
        url: finalUrl.toString(),
        status: resp.status,
        bytes: buf.byteLength,
        chars: text.length,
        ms: Date.now() - started,
      });
      return {
        content: JSON.stringify({
          url: finalUrl.toString(),
          status: resp.status,
          contentType,
          bytes: buf.byteLength,
          chars: text.length,
          truncated: clipped,
          text: clipped ? text.slice(0, charLimit) : text,
        }),
        isError: false,
      };
    }

    const truncated = buf.byteLength > limit;
    const body = (truncated ? buf.subarray(0, limit) : buf).toString("utf8");

    ctx.logger("fetch.done", {
      url: finalUrl.toString(),
      status: resp.status,
      bytes: buf.byteLength,
      ms: Date.now() - started,
    });

    // 失败（4xx/5xx）时只回状态码和简短原因，不回填整页 HTML：
    // 错误页正文对模型没有价值，还会灌一大坨噪声，拖慢收敛、浪费 token。
    if (!resp.ok) {
      return {
        content: JSON.stringify({
          url: finalUrl.toString(),
          status: resp.status,
          statusText: resp.statusText,
          contentType,
          bytes: buf.byteLength,
          hint: `抓取失败（HTTP ${resp.status}）。可尝试换一个 URL，或直接用已搜到的信息作答。`,
        }),
        isError: true,
      };
    }

    return {
      content: JSON.stringify({
        url: finalUrl.toString(),
        status: resp.status,
        contentType,
        bytes: buf.byteLength,
        truncated,
        html: body,
      }),
      isError: false,
    };
  },
};

/** 从 HTML 里抽 http(s) 链接，相对路径按 baseUrl 补全 */
export const extractLinksTool: ToolDefinition = {
  name: "extract_links",
  description: "从 HTML 文本中抽取 a[href] 链接，返回 JSON 数组：{text,url,host}。相对路径会按 baseUrl 补全。",
  parameters: {
    type: "object",
    properties: {
      html: { type: "string", description: "页面 HTML 原文" },
      baseUrl: { type: "string", description: "用于补全相对路径的基准 URL" },
      limit: { type: "number", description: "最多返回多少条，默认 20" },
    },
    required: ["html", "baseUrl"],
    additionalProperties: false,
  },
  run(input) {
    const html = str(input, "html");
    const base = str(input, "baseUrl");
    const limit = Math.min(num(input, "limit", 20), 100);
    const seen = new Set<string>();
    const out: Array<{ text: string; url: string; host: string }> = [];

    const re = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && out.length < limit) {
      const href = m[1]!.trim();
      if (/^(javascript:|mailto:|tel:)/i.test(href)) continue;
      let abs: URL;
      try {
        abs = new URL(href, base);
      } catch {
        continue;
      }
      if (abs.protocol !== "http:" && abs.protocol !== "https:") continue;
      const key = abs.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text: stripTags(m[2]!).slice(0, 80), url: key, host: abs.hostname });
    }

    return { content: JSON.stringify({ count: out.length, links: out }) };
  },
};

/**
 * 从网页里直接提取图片链接：抓页面 → 解析 <img> → 拼绝对 URL。
 * 解决「用户要图片直链、模型却绕去查 API 或纠结词条名」的问题——一步到位。
 */
export const extractImagesTool: ToolDefinition = {
  name: "extract_images",
  description:
    "抓取一个网页并提取其中的图片直链，返回 JSON：{count,images:[{url,alt,width,height}]}。" +
    "url 是可直接打开的完整图片地址（相对路径会自动补全）。适用于「从某个页面找出图片链接」的任务。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "要提取图片的网页地址，例如 https://example.com/gallery" },
      limit: { type: "number", description: "最多返回多少张图，默认 20，最大 50" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  async run(input, ctx) {
    const rawUrl = str(input, "url");
    const verdict = ctx.scope.canFetchUrl(rawUrl);
    if (!verdict.allowed) return { content: `[scope] ${verdict.reason}`, isError: true };

    const limit = Math.min(num(input, "limit", 20), 50);
    const started = Date.now();
    // 必须用上下文里的 fetch：评测环境里它走平台代理，直连会被判「无法验证 HTTPS 连接」
    const doFetch = ctx.fetch ?? fetch;
    const resp = await doFetch(rawUrl, {
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
      signal: ctx.signal,
      redirect: "follow",
    });

    const finalUrl = new URL(resp.url || rawUrl);
    const finalVerdict = ctx.scope.canFetchUrl(finalUrl.toString());
    if (!finalVerdict.allowed) {
      return { content: `[scope] 重定向到 ${finalUrl.hostname} 被拒绝：${finalVerdict.reason}`, isError: true };
    }

    if (!resp.ok) {
      return {
        content: JSON.stringify({ url: finalUrl.toString(), status: resp.status, count: 0, images: [], hint: `抓取失败（HTTP ${resp.status}）` }),
        isError: true,
      };
    }

    const html = await resp.text();
    const images = extractImages(html, finalUrl, limit);
    ctx.logger("images.done", { url: finalUrl.toString(), count: images.length, ms: Date.now() - started });

    return {
      content: JSON.stringify({ url: finalUrl.toString(), count: images.length, images }),
    };
  },
};

/** 从 HTML 提取 <img> 的直链；优先正文大图，跳过图标/像素图 */
function extractImages(html: string, baseUrl: URL, limit: number): Array<{ url: string; alt: string; width: number; height: number }> {
  const out: Array<{ url: string; alt: string; width: number; height: number }> = [];
  const seen = new Set<string>();
  // 同时支持单双引号、src 顺序不固定
  const re = /<img\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const tag = m[0]!;
    const src = attrOf(tag, "src");
    if (!src) continue;
    const abs = toAbsolute(src, baseUrl);
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);

    const alt = decodeHtmlEntities(attrOf(tag, "alt") ?? "");
    // 萌娘百科正文图带 data-file-width；普通图退到 width/height 属性
    const w = intOf(attrOf(tag, "data-file-width")) || intOf(attrOf(tag, "width"));
    const h = intOf(attrOf(tag, "data-file-height")) || intOf(attrOf(tag, "height"));

    // 跳过明显的 1×1 追踪像素与极小图标
    if ((w && w <= 2) || (h && h <= 2)) continue;
    if (w && h && w * h <= 0) continue;

    out.push({ url: abs, alt, width: w ?? 0, height: h ?? 0 });
  }
  return out;
}

/** 从一段 <img ...> 里取某个属性值（属性名大小写不敏感） */
function attrOf(tag: string, name: string): string | undefined {
  const re = new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i");
  return re.exec(tag)?.[1];
}

function toAbsolute(src: string, base: URL): string | undefined {
  try {
    const u = new URL(src, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    // 图片 CDN 普遍把缩放/裁剪参数拼在路径上（`!/fw/240`、`!cover` 等），
    // 这类后缀只影响尺寸，去掉后拿到的才是原图。按路径形态判断，不绑定具体站点。
    const bang = u.pathname.indexOf("!");
    if (bang > 0) {
      u.pathname = u.pathname.slice(0, bang);
      u.search = "";
    }
    return u.toString();
  } catch {
    return undefined;
  }
}

function intOf(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? n : undefined;
}

function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    const code = name.startsWith("#x")
      ? parseInt(name.slice(2), 16)
      : name.startsWith("#")
        ? parseInt(name.slice(1), 10)
        : NaN;
    if (!Number.isNaN(code)) return String.fromCodePoint(code);
    const map: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
    return map[name.toLowerCase()] ?? whole;
  });
}

/** 把整理好的 Markdown 写进 out/ 目录（限制在 rootDir 内，防目录穿越） */
export const saveMarkdownTool: ToolDefinition = {
  name: "save_markdown",
  description: "把 Markdown 文本保存到工作目录的 out/ 下，返回写入字节数与绝对路径。",
  parameters: {
    type: "object",
    properties: {
      filename: { type: "string", description: "文件名，例如 report.md" },
      content: { type: "string", description: "Markdown 正文" },
    },
    required: ["filename", "content"],
    additionalProperties: false,
  },
  async run(input) {
    const filename = str(input, "filename");
    const content = str(input, "content");
    const root = resolve(process.cwd(), "out");
    const target = resolve(root, filename);
    if (target !== root && !target.startsWith(root + sep)) {
      return { content: `[scope] 拒绝写入 ${target}：只能写入 out/ 目录`, isError: true };
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
    return {
      content: JSON.stringify({ path: target, bytes: Buffer.byteLength(content, "utf8") }),
    };
  },
};

function wantsRaw(input: Record<string, unknown>): boolean {
  return input.raw === true;
}

/** content-type 不可靠（不少站点给 text/plain），再嗅一眼前几个字节 */
function looksLikeHtml(contentType: string, buf: Buffer): boolean {
  if (/html|xml/i.test(contentType)) return true;
  if (contentType && !/text\//i.test(contentType)) return false;
  const head = buf.subarray(0, 200).toString("utf8").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.includes("<head");
}

export const webTools: ToolDefinition[] = [fetchUrlTool, extractLinksTool, extractImagesTool, saveMarkdownTool];
