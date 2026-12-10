/**
 * web_search：给 agent 一个"先搜再抓"的入口。
 *
 * 为什么需要它：crawler 的 web_fetch 只能抓已知 URL。要回答"帮我查 X 的最新资料"
 * 这类任务，模型必须先拿到候选链接，否则只能瞎猜域名。
 *
 * 与 scope 的关系（重要）：
 *   - 搜索请求固定发往**配置的搜索端点**，URL 不由模型控制，因此不走抓取主机白名单；
 *   - 但工具本身仍受 scope 的工具白名单约束（不想让它联网就把 web_search 从 allowedTools 里去掉）；
 *   - 搜索结果里的真实页面依旧要用 web_fetch 抓，那一步照常受主机白名单限制。
 *
 * 后端（provider）—— 为什么要做多引擎：
 *   单一引擎在中文长尾问题上会"静默降级"：必应遇到冷门 query 时不给报错，
 *   而是退化成对首词的词典结果（问"张铁牛在网络上指的是谁"，它返回"张"字百科）。
 *   这种失败比报错更危险，模型会拿着错误链接一本正经地编答案。
 *   所以这里做三件事：
 *     1. 多引擎：360（so.com）/ 必应 / 百度 / DuckDuckGo / Tavily，各写一个解析器；
 *     2. 自动路由：中文 query 先走 360，英文/技术类先走必应，配了 Tavily key 则优先 Tavily；
 *     3. 质量闸门：用 query 的 CJK 二元组 + 英文词算命中率，低于阈值就换下一个引擎重试，
 *        并把"低置信"显式写进返回值，让模型知道该换关键词，而不是直接开编。
 *
 * 零第三方依赖：只用 fetch + 正则。解析器按页面特征识别，页面改版时只换解析层。
 */
import type { ToolDefinition, ToolResult } from "../types";
import { clampNumber, decodeEntities, readNumber, readString, stripInlineTags } from "./params";

/** 360 搜索：中文长尾覆盖最好，实测可稳定直连，且结果里带 data-mdurl 真实地址 */
export const SO_ENDPOINT = "https://www.so.com/s";
/** 必应：英文 / 技术类首选，国内可直连；中文长尾会静默降级，只作兜底 */
export const BING_ENDPOINT = "https://www.bing.com/search";
/** 百度：中文结果最全，但无 cookie 时容易跳安全验证，排在 360 之后 */
export const BAIDU_ENDPOINT = "https://www.baidu.com/s";
/** DuckDuckGo html 轻量版：结构干净，但部分网络环境不可达 */
export const DUCKDUCKGO_ENDPOINT = "https://html.duckduckgo.com/html/";
/** Tavily 搜索 API：返回结构化 JSON，需要 key */
export const TAVILY_ENDPOINT = "https://api.tavily.com/search";
/** 默认端点 = 中文默认引擎，保留旧名字方便 doctor / 文档引用 */
export const DEFAULT_SEARCH_ENDPOINT = SO_ENDPOINT;

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

export type SearchProvider = "so" | "bing" | "baidu" | "duckduckgo" | "tavily" | "custom";

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchOptions {
  /** 自定义 HTML 搜索端点（SearXNG 等）；一旦设置就只用它，不再自动选引擎 */
  endpoint?: string;
  /** 指定后端；"auto"（默认）按 query 语种自动选并逐级回退 */
  provider?: SearchProvider | "auto";
  /** Tavily API key；不传则取 RUOXI_TAVILY_KEY */
  apiKey?: string;
  /** 便于测试注入；默认用全局 fetch */
  fetchImpl?: typeof fetch;
  userAgent?: string;
  /** 自定义解析器：换搜索引擎时只换这一层 */
  parse?: (html: string, limit: number) => SearchHit[];
  /** 质量闸门阈值（0~1）；默认 0.35 */
  minCoverage?: number;
  /** 单个搜索后端的超时（毫秒）。多个后端并行跑，总耗时≈最慢的那个。默认 8000 */
  timeoutMs?: number;
}

/** Tavily 响应：{results:[{title,url,content,...}]}；把 content 当摘要 */
export function parseTavilyJson(json: unknown, limit: number): SearchHit[] {
  if (!json || typeof json !== "object") return [];
  const results = (json as { results?: unknown }).results;
  if (!Array.isArray(results)) return [];
  const hits: SearchHit[] = [];
  for (const item of results) {
    if (hits.length >= limit) break;
    if (!item || typeof item !== "object") continue;
    const r = item as { title?: unknown; url?: unknown; content?: unknown };
    const url = typeof r.url === "string" ? r.url : "";
    const title = typeof r.title === "string" ? r.title : "";
    if (!/^https?:\/\//i.test(url) || !title) continue;
    hits.push({ title, url, snippet: typeof r.content === "string" ? r.content : "" });
  }
  return hits;
}

// ============ 解析器 ============

/**
 * 按页面特征自动选解析器。
 * 顺序很关键：先认结构最独特的（必应 / DDG），再试 360、百度，避免互相误判。
 */
export function parseSearchHtml(html: string, limit = 5): SearchHit[] {
  if (/class="[^"]*\bb_algo\b/.test(html)) return parseBingHtml(html, limit);
  if (/\bresult__a\b/.test(html)) return parseDuckDuckGoHtml(html, limit);
  const so = parseSoHtml(html, limit);
  if (so.length > 0) return so;
  return parseBaiduHtml(html, limit);
}

/** 解析必应结果页：标题在 h2>a，摘要在 <p class="b_lineclamp…"> */
export function parseBingHtml(html: string, limit = 5): SearchHit[] {
  const anchorRe = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<p\b[^>]*class="[^"]*\bb_(?:lineclamp|algoSlug)\w*[^"]*"[^>]*>([\s\S]*?)<\/p>/gi;

  const anchors: Array<{ title: string; url: string; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const url = decodeBingHref(m[1]!);
    const title = stripInlineTags(m[2]!);
    if (!url || !title) continue;
    anchors.push({ title, url, end: anchorRe.lastIndex });
  }

  const snippets: Array<{ text: string; start: number }> = [];
  while ((m = snippetRe.exec(html)) !== null) {
    snippets.push({ text: stripInlineTags(m[1]!), start: m.index });
  }

  return pair(anchors, snippets, limit);
}

/**
 * 解析 DuckDuckGo html 版结果页。
 * 结构：<a class="result__a" href="//duckduckgo.com/l/?uddg=<encoded>">标题</a>
 *       <a class="result__snippet">摘要</a>
 */
export function parseDuckDuckGoHtml(html: string, limit = 5): SearchHit[] {
  const anchorRe = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/gi;

  const anchors: Array<{ title: string; url: string; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const url = decodeDuckDuckGoHref(m[1]!);
    const title = stripInlineTags(m[2]!);
    if (!url || !title) continue;
    anchors.push({ title, url, end: anchorRe.lastIndex });
  }

  const snippets: Array<{ text: string; start: number }> = [];
  while ((m = snippetRe.exec(html)) !== null) {
    snippets.push({ text: stripInlineTags(m[1]!), start: m.index });
  }

  return pair(anchors, snippets, limit);
}

/**
 * 解析 360（so.com）结果页。
 * 结构：<li class="res-list"> … <h3><a href="https://www.so.com/link?m=…" data-mdurl="真实地址">标题</a></h3>
 *       <p class="res-desc"><span data-result-summary>摘要</span></p>
 * 关键：优先取 data-mdurl —— 那是真实目标地址；只有 href 的话会拿到 so.com 的跳转链，
 * 后续 web_fetch 会被"重定向到别的域"卡住。
 * 首页还会混进"其他人还搜了"、导航卡片（hao.360.com）等非结果条目，这里一并过滤。
 */
export function parseSoHtml(html: string, limit = 5): SearchHit[] {
  const blockRe = /<li[^>]*class="[^"]*\bres-list\b[^"]*"/gi;
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const marks: Array<{ at: number; head: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null) marks.push({ at: m.index, head: m[0] });

  for (let i = 0; i < marks.length && hits.length < limit; i++) {
    const from = marks[i]!.at;
    const to = i + 1 < marks.length ? marks[i + 1]!.at : Math.min(html.length, from + 8000);
    const block = html.slice(from, to);

    const titleRaw = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(block)?.[1];
    if (!titleRaw) continue;
    const title = stripInlineTags(titleRaw);
    if (!title || /^(其他人还搜了|相关搜索|大家还在搜)/.test(title)) continue;

    const mdurl = /data-mdurl="([^"]+)"/i.exec(block)?.[1];
    const href = /<a\b[^>]*href="([^"]+)"/i.exec(block)?.[1];
    const url = cleanUrl(mdurl ? decodeEntities(mdurl) : href ? decodeEntities(href) : "");
    if (!url) continue;
    const host = safeHost(url);
    if (!host || /(^|\.)so\.com$|(^|\.)360\.com$|(^|\.)360\.cn$|(^|\.)qihoo\.com$/i.test(host)) continue;
    if (seen.has(url)) continue;
    seen.add(url);

    const snippet =
      /<span[^>]*data-result-summary[^>]*>([\s\S]*?)<\/span>/i.exec(block)?.[1] ??
      /<p[^>]*class="[^"]*res-desc[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1] ??
      "";
    hits.push({ title, url, snippet: stripInlineTags(snippet) });
  }
  return hits;
}

/**
 * 解析百度结果页。
 * 结构：<div class="result c-container" … mu="真实地址"> … <h3><a href="/link?url=…">标题</a></h3>
 *       <span class="content-right_…">摘要</span>
 * mu 属性是真实目标地址；拿不到 mu 时退回 /link?url= 跳转链（web_fetch 会跟随到最终页）。
 */
export function parseBaiduHtml(html: string, limit = 5): SearchHit[] {
  const blockRe = /<div[^>]*class="[^"]*\bc-container\b[^"]*"[^>]*>/gi;
  const marks: Array<{ at: number; head: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null) marks.push({ at: m.index, head: m[0] });

  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < marks.length && hits.length < limit; i++) {
    const from = marks[i]!.at;
    const to = i + 1 < marks.length ? marks[i + 1]!.at : Math.min(html.length, from + 12000);
    const head = marks[i]!.head;
    const block = html.slice(from, to);

    const titleRaw = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(block)?.[1];
    if (!titleRaw) continue;
    const title = stripInlineTags(titleRaw);
    if (!title) continue;

    const mu = /\smu="([^"]+)"/i.exec(head)?.[1];
    const href = /<h3[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"/i.exec(block)?.[1];
    const url = cleanUrl(mu ? decodeEntities(mu) : href ? decodeEntities(href) : "");
    if (!url || seen.has(url)) continue;
    seen.add(url);

    const snippet =
      innerHtmlByClass(block, /content-right/) ??
      innerHtmlByClass(block, /c-abstract/) ??
      innerHtmlByClass(block, /c-color-text/) ??
      "";
    hits.push({ title, url, snippet: stripInlineTags(snippet) });
  }
  return hits;
}

/**
 * 取“class 里含某段特征”的第一个元素的内部 HTML。
 * 用反引用保证配对的闭合标签是同一个标签名（</span> 或 </div>），
 * 避免百度换标签时整段解析失败。类名形如 content-right_8Zs40 这种带哈希后缀也能命中。
 */
function innerHtmlByClass(block: string, cls: RegExp): string | undefined {
  const re = new RegExp(`<([a-z0-9]+)\\b[^>]*class="[^"]*(?:${cls.source})[^"]*"[^>]*>([\\s\\S]*?)<\\/\\1>`, "i");
  return re.exec(block)?.[2];
}

/** 摘要按文档顺序与锚点配对，缺摘要的条目允许 snippet 为空串 */function pair(
  anchors: Array<{ title: string; url: string; end: number }>,
  snippets: Array<{ text: string; start: number }>,
  limit: number,
): SearchHit[] {
  const hits: SearchHit[] = [];
  let si = 0;
  for (const a of anchors) {
    if (hits.length >= limit) break;
    while (si < snippets.length && snippets[si]!.start < a.end) si += 1;
    const snippet = si < snippets.length ? snippets[si++]!.text : "";
    hits.push({ title: a.title, url: a.url, snippet });
  }
  return hits;
}

/** DDG 把真实地址塞在 /l/?uddg= 参数里，这里解回原始 URL */
function decodeDuckDuckGoHref(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/&amp;/g, "&");
  if (!cleaned) return undefined;
  try {
    const url = new URL(cleaned.startsWith("//") ? `https:${cleaned}` : cleaned, "https://duckduckgo.com");
    const uddg = url.searchParams.get("uddg");
    if (uddg) return uddg;
    if (url.hostname.endsWith("duckduckgo.com")) return undefined; // 广告 / 站内跳转
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

/**
 * 必应部分结果走 /ck/a?u=a1<base64url> 跳转，需要还原成真实地址；
 * 还原不了就丢掉，绝不让模型拿到一个必应内部跳转链接去抓。
 */
function decodeBingHref(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/&amp;/g, "&");
  if (!cleaned) return undefined;
  try {
    const url = new URL(cleaned, "https://www.bing.com");
    if (/bing\.com$/i.test(url.hostname) && url.pathname.startsWith("/ck/a")) {
      const encoded = url.searchParams.get("u");
      if (!encoded) return undefined;
      const payload = encoded.startsWith("a1") ? encoded.slice(2) : encoded;
      const decoded = Buffer.from(payload, "base64url").toString("utf8");
      return /^https?:\/\//i.test(decoded) ? decoded : undefined;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

/** 只接受 http/https 绝对地址，其他一律丢弃 */
function cleanUrl(raw: string): string | undefined {
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  try {
    const url = new URL(cleaned);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function safeHost(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

// ============ 结果质量闸门 ============

const CJK_RE = /[\u3400-\u9fff]/;

/** query 里有汉字就走中文引擎 */
export function hasCjk(text: string): boolean {
  return CJK_RE.test(text);
}

/**
 * 打分前先剥掉提问套话。
 * "张铁牛**在网络上指的是谁**"真正要匹配的只有"张铁牛"三个字；
 * 把疑问词算进分母会让正确结果被误判成低质量（3/11 判低分，剥完是 3/3 = 满分）。
 * 只影响评分，发给搜索引擎的 query 仍是原句。
 */
const QUESTION_NOISE =
  /(请问|想问一下|想问|想知道|有谁知道|谁知道|在网络上|网络上|网上说的|指的|指的是谁|指的是|是说谁|是谁|是什么|什么是|为什么|怎么样|怎么办|怎么|如何|多少|哪些|哪个|能不能|可以吗|吗|呢|呀|啊)/g;

export function scoreQuery(query: string): string {
  const cleaned = query.replace(QUESTION_NOISE, "");
  return (cleaned.match(/[\u3400-\u9fff]/g) ?? []).length >= 2 || /[a-z0-9]{2,}/i.test(cleaned)
    ? cleaned
    : query;
}

/**
 * 前 3 条结果覆盖了 query 的多少（0~1）。
 *
 * 为什么不用"词元命中率"：中文没有空格，二元组会把"在网络上""指的是谁"拆成一堆
 * 跨词边界的假词（"的是""谁提""上指"），任何正常结果都不可能命中，导致好结果被误判成低质量。
 * 这里改成**字符覆盖**：拿 query 和结果文本做最长公共子串（最短 2 字）贪心匹配，
 * 统计被覆盖的字符比例。这样"张铁牛"命中 3 个字就是 3/3，
 * 换引擎前后可比；而只命中"张"一个字的必应退化结果会被判 0（单字不算命中）。
 * 英文按整词命中，避免 "in" 这种短词到处误中。
 */
export function hitCoverage(query: string, hits: SearchHit[]): number {
  if (hits.length === 0) return 0;
  const scored = scoreQuery(query);
  const corpus = normalizeText(hits.slice(0, 3).map((h) => `${h.title} ${h.snippet}`).join("\n"));
  const cjk = (scored.match(/[\u3400-\u9fff]+/g) ?? []).join("");
  const latin = (scored.toLowerCase().match(/[a-z0-9][a-z0-9+#._-]*/g) ?? []).filter((w) => w.length >= 2);
  const total = cjk.length + latin.length;
  if (total === 0) return 0;

  let cjkHit = 0;
  if (cjk.length > 0) {
    const marked = new Array<boolean>(cjk.length).fill(false);
    for (let i = 0; i < cjk.length - 1; i++) {
      if (marked[i]) continue;
      let len = 2;
      while (i + len <= cjk.length && corpus.includes(cjk.slice(i, i + len))) len += 1;
      len -= 1; // 退回到最长命中长度
      if (len >= 2) for (let k = i; k < i + len; k++) marked[k] = true;
    }
    cjkHit = marked.filter(Boolean).length;
  }

  const latinHit = latin.filter((w) => corpus.includes(w)).length;
  return (cjkHit + latinHit) / total;
}

/** 去掉空白与标点再比对：全角逗号、书名号不该影响命中判断 */
function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** 匹配度低于阈值就换引擎；阈值默认 0.35，可被 WebSearchOptions.minCoverage 覆盖 */
export function isLowQuality(query: string, hits: SearchHit[], minCoverage = 0.35): boolean {
  return hitCoverage(query, hits) < minCoverage;
}

// ============ 请求装配 ============

interface ProviderPlan {
  provider: SearchProvider;
  endpoint: string;
  method: "GET" | "POST";
  url: (q: string) => string;
  headers: Record<string, string>;
  /** JSON 后端（Tavily）不需要 HTML 解析器 */
  parse?: (html: string, limit: number) => SearchHit[];
  /** 页面里出现这些特征就当被反爬拦了 */
  blockedBy?: RegExp;
}

function planFor(provider: SearchProvider, options: {
  endpoint?: string;
  apiKey?: string;
  userAgent: string;
  parse?: (html: string, limit: number) => SearchHit[];
}): ProviderPlan {
  const ua = options.userAgent;
  const base: Record<string, string> = {
    "user-agent": ua,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  };
  switch (provider) {
    case "so":
      return {
        provider,
        endpoint: SO_ENDPOINT,
        method: "GET",
        url: (q) => `${SO_ENDPOINT}?q=${encodeURIComponent(q)}&ie=utf-8`,
        headers: { ...base, referer: "https://www.so.com/" },
        parse: options.parse ?? parseSoHtml,
        blockedBy: /<title>[^<]*(访问异常|安全验证)/,
      };
    case "bing":
      return {
        provider,
        endpoint: BING_ENDPOINT,
        method: "GET",
        url: (q) => `${BING_ENDPOINT}?q=${encodeURIComponent(q)}&mkt=zh-CN&setlang=zh-Hans`,
        headers: base,
        parse: options.parse ?? parseBingHtml,
      };
    case "baidu":
      return {
        provider,
        endpoint: BAIDU_ENDPOINT,
        method: "GET",
        url: (q) => `${BAIDU_ENDPOINT}?wd=${encodeURIComponent(q)}&ie=utf-8&rn=10`,
        headers: { ...base, referer: "https://www.baidu.com/" },
        parse: options.parse ?? parseBaiduHtml,
        blockedBy: /百度安全验证|<title>[^<]*验证/,
      };
    case "duckduckgo":
      return {
        provider,
        endpoint: DUCKDUCKGO_ENDPOINT,
        method: "GET",
        url: (q) => `${DUCKDUCKGO_ENDPOINT}?q=${encodeURIComponent(q)}`,
        headers: base,
        parse: options.parse ?? parseDuckDuckGoHtml,
      };
    case "tavily":
      return {
        provider,
        endpoint: TAVILY_ENDPOINT,
        method: "POST",
        url: () => TAVILY_ENDPOINT,
        headers: { "content-type": "application/json", "user-agent": ua, ...(options.apiKey ? { "x-api-key": options.apiKey } : {}) },
      };
    case "custom":
    default: {
      const endpoint = options.endpoint ?? DEFAULT_SEARCH_ENDPOINT;
      return {
        provider: "custom",
        endpoint,
        method: "GET",
        url: (q) => `${endpoint}${endpoint.includes("?") ? "&" : "?"}q=${encodeURIComponent(q)}`,
        headers: base,
        parse: options.parse ?? parseSearchHtml,
      };
    }
  }
}

/** 指定后端名 -> 规范后端；"auto"/未知返回 auto */
export function normalizeProvider(raw: string | undefined): SearchProvider | "auto" {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v || v === "auto") return "auto";
  if (v === "so" || v === "360" || v === "so360" || v === "socom") return "so";
  if (v === "bing" || v === "cnbing") return "bing";
  if (v === "baidu") return "baidu";
  if (v === "ddg" || v === "duckduckgo" || v === "duck") return "duckduckgo";
  if (v === "tavily") return "tavily";
  if (v === "custom" || v === "html") return "custom";
  return "auto";
}

/**
 * 决定尝试顺序。
 *   - 显式给了自定义端点：只用它（SearXNG 自建等场景）；
 *   - 显式指定后端：只用它，失败就报错，不偷偷换（便于排查）；
 *   - auto：配了 Tavily key 先走 Tavily；中文 query 先用 360，英文先用必应，后面依次兜底。
 */
export function resolveSearchChain(input: {
  provider?: SearchProvider | "auto";
  query: string;
  endpoint?: string;
  apiKey?: string;
}): SearchProvider[] {
  if (input.endpoint) return ["custom"];
  const provider = input.provider ?? "auto";
  if (provider !== "auto") return [provider];
  const zh: SearchProvider[] = ["so", "bing", "baidu"];
  // DuckDuckGo 在评测网络里长期不可达（每次都挂到超时），自动链里不再带它；
  // 需要时仍可显式 provider=duckduckgo 指定。
  const en: SearchProvider[] = ["bing", "so"];
  const chain = hasCjk(input.query) ? zh : en;
  return input.apiKey ? ["tavily", ...chain] : chain;
}


// ============ 并行执行与结果融合 ============

export interface SearchAttempt {
  provider: SearchProvider;
  hits: SearchHit[];
  coverage: number;
  ms: number;
  /** 失败原因；成功时为空 */
  reason?: string;
}

export interface AttemptInput {
  name: SearchProvider;
  query: string;
  limit: number;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  userAgent: string;
  endpoint?: string;
  apiKey?: string;
  parse?: (html: string, limit: number) => SearchHit[];
  signal?: AbortSignal;
}

/**
 * 只跑一个后端，永不抛错：失败也返回带 reason 的空结果。
 * 这样 Promise.all 不会被任何一个引擎拖垮，也不会因为一个超时丢掉别家的结果。
 */
export async function attemptProvider(input: AttemptInput): Promise<SearchAttempt> {
  const started = Date.now();
  const plan = planFor(input.name, {
    endpoint: input.endpoint,
    apiKey: input.apiKey,
    userAgent: input.userAgent,
    parse: input.parse,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`搜索超时 ${input.timeoutMs}ms`)), input.timeoutMs);
  const onOuterAbort = () => controller.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    const resp =
      input.name === "tavily"
        ? await input.fetchImpl(plan.endpoint, {
            method: "POST",
            headers: plan.headers,
            body: JSON.stringify({ api_key: input.apiKey, query: input.query, max_results: input.limit, search_depth: "basic" }),
            signal: controller.signal,
            redirect: "follow",
          })
        : await input.fetchImpl(plan.url(input.query), {
            method: "GET",
            headers: plan.headers,
            signal: controller.signal,
            redirect: "follow",
          });

    if (!resp.ok) {
      return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: `HTTP ${resp.status} ${resp.statusText}`.trim() };
    }

    const body = await resp.text();
    if (plan.blockedBy?.test(body.slice(0, 20000))) {
      return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "被反爬拦截（验证页）" };
    }

    let hits: SearchHit[];
    if (input.name === "tavily") {
      try {
        hits = parseTavilyJson(JSON.parse(body), input.limit).slice(0, input.limit);
      } catch {
        return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "返回的不是合法 JSON" };
      }
    } else {
      const parser = plan.parse;
      if (!parser) return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "缺少 HTML 解析器" };
      hits = parser(body, input.limit).slice(0, input.limit);
    }

    if (hits.length === 0) {
      return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "没解析出结果（页面改版或被拦截）" };
    }
    return { provider: input.name, hits, coverage: hitCoverage(input.query, hits), ms: Date.now() - started };
  } catch (err) {
    return {
      provider: input.name,
      hits: [],
      coverage: 0,
      ms: Date.now() - started,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * 多引擎结果融合。
 *
 * 只用一个引擎的问题不是"少"，而是"偏"：同一 query 在 360 和必应可能一家命中、
 * 一家全是词典废页。并行拿到的结果按**与查询的字符覆盖率**重排、按 URL 去重，
 * 让模型看到的前几条尽量是真相关页，而不是某个引擎的排序偏好。
 */
export function mergeHits(attempts: ReadonlyArray<SearchAttempt>, query: string, limit: number): SearchHit[] {
  // 同一 URL 在多家引擎都会出现，但摘要质量不同：保留"更相关、摘要更完整"的那条，
  // 而不是谁先到谁赢（先到的往往是被降级的引擎）。
  const byKey = new Map<string, { hit: SearchHit; score: number; rank: number; order: number }>();

  attempts.forEach((attempt, order) => {
    attempt.hits.forEach((hit, rank) => {
      const key = normalizeUrlKey(hit.url);
      if (!key) return;
      const score = hitCoverage(query, [hit]);
      const existing = byKey.get(key);
      if (
        existing &&
        (score < existing.score ||
          (Math.abs(score - existing.score) < 1e-9 && hit.snippet.length <= existing.hit.snippet.length))
      ) {
        return;
      }
      byKey.set(key, { hit, score, rank, order });
    });
  });

  const scored = [...byKey.values()];
  scored.sort((a, b) => b.score - a.score || a.rank - b.rank || a.order - b.order);
  return scored.slice(0, limit).map((s) => s.hit);
}

function normalizeUrlKey(url: string): string | undefined {
  try {
    const u = new URL(url);
    u.hash = "";
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.hostname.toLowerCase()}${path}${u.search}`;
  } catch {
    return undefined;
  }
}

// ============ 工具 ============


/** 进程内搜索缓存：同一 query 秒回，既省钱又能让 TUI 展示"缓存命中" */
const CACHE = new Map<string, { at: number; value: string }>();
const CACHE_TTL_MS = 10 * 60 * 1000;

/** 便于测试隔离缓存 */
export function clearSearchCache(): void {
  CACHE.clear();
}

export function createWebSearchTool(options: WebSearchOptions = {}): ToolDefinition {
  const endpoint = options.endpoint ?? process.env.RUOXI_SEARCH_ENDPOINT;
  const provider =
    options.provider ?? normalizeProvider(process.env.RUOXI_SEARCH_PROVIDER);
  const apiKey = options.apiKey ?? process.env.RUOXI_TAVILY_KEY;
  const fetchImpl = options.fetchImpl ?? fetch;
  const userAgent = options.userAgent ?? BROWSER_UA;
  const minCoverage = options.minCoverage ?? 0.35;
  /** 缓存开关：html 后端默认开；测试注入 fetchImpl 时自动关，避免测试间串味 */
  const useCache = options.fetchImpl === undefined;

  return {
    name: "web_search",
    description:
      "用关键词搜索网页，返回 JSON：{query,provider,count,results:[{title,url,snippet}],lowConfidence?}。" +
      "默认并行查询多个引擎（中文 so/bing/baidu，英文 bing/so/duckduckgo）并按相关性融合、去重，" +
      "比单引擎更不容易被某家的降级结果带偏；也可指定 provider 只查一家。" +
      "只拿候选链接和摘要；要读正文请再用 web_fetch 抓具体 URL（那一步受主机白名单约束）。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词，2~200 字符。查具体人名/事件梗时保留原名，不要只写姓氏" },
        limit: { type: "number", description: "返回条数，默认 5，最大 20" },
        provider: {
          type: "string",
          enum: ["auto", "so", "bing", "baidu", "duckduckgo"],
          description: "搜索后端，默认 auto；中文冷门问题用 so（360）或 baidu，英文技术资料用 bing",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async run(input, ctx): Promise<ToolResult> {
      const query = readString(input, "query").slice(0, 200);
      const limit = clampNumber(readNumber(input, "limit", 5), 1, 20);
      const requested = normalizeProvider(typeof input.provider === "string" ? input.provider : undefined);
      const chain = resolveSearchChain({ provider: requested === "auto" ? provider : requested, query, endpoint, apiKey });
      const started = Date.now();
      ctx.logger("search.start", { query, limit, providers: chain, minCoverage });

      const cacheKey = `${chain.join(">")}|${endpoint ?? ""}|${query}|${limit}|${minCoverage}`;
      if (useCache) {
        const hit = CACHE.get(cacheKey);
        if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
          ctx.logger("search.cache", { query, hit: true });
          return { content: hit.value };
        }
      }

      if (chain.includes("tavily") && !apiKey) {
        return {
          content: "[search] 已选 tavily 后端但缺少 API key：请设置 RUOXI_TAVILY_KEY，或改用 auto / so / bing。",
          isError: true,
        };
      }

      const timeoutMs = options.timeoutMs ?? 6000;
      // 并行打三个引擎：总耗时≈最慢的一个，而不是三家相加；
      // 结果按相关性融合，避免"第一个引擎跑偏就整题跟着跑偏"。
      const outcomes = await Promise.all(
        chain.map((name) =>
          attemptProvider({
            name,
            query,
            limit,
            timeoutMs,
            fetchImpl,
            userAgent,
            endpoint,
            apiKey,
            parse: options.parse,
            signal: ctx.signal,
          }),
        ),
      );

      const usable = outcomes.filter((o) => o.hits.length > 0);
      const bestSingle = usable.length > 0 ? usable.reduce((a, b) => (b.coverage > a.coverage ? b : a)) : undefined;
      const merged = bestSingle ? mergeHits(usable, query, limit) : [];
      const coverage = bestSingle ? hitCoverage(query, merged) : 0;

      const failures: Array<{ provider: string; reason: string }> = [];
      for (const outcome of outcomes) {
        if (outcome.hits.length === 0) {
          failures.push({ provider: outcome.provider, reason: outcome.reason ?? "无结果" });
          continue;
        }
        if (outcome.provider !== bestSingle?.provider && outcome.coverage < minCoverage) {
          failures.push({ provider: outcome.provider, reason: `结果匹配度低（${Math.round(outcome.coverage * 100)}%）` });
        }
        ctx.logger("search.provider", {
          provider: outcome.provider,
          ok: true,
          count: outcome.hits.length,
          coverage: Number(outcome.coverage.toFixed(2)),
          ms: outcome.ms,
        });
      }

      if (!bestSingle) {
        ctx.logger("search.done", { query, count: 0, tried: failures.length });
        return {
          content: JSON.stringify({
            query,
            provider: chain[0] ?? "custom",
            tried: failures,
            count: 0,
            results: [],
            note:
              "所有搜索后端都没拿到结果：" +
              failures.map((f) => `${f.provider}=${f.reason}`).join("；") +
              "。可稍后重试、换个关键词，或指定 provider=baidu 再试一次。",
          }),
          isError: true,
        };
      }

      ctx.logger("search.merge", {
        query,
        engines: usable.map((u) => u.provider),
        count: merged.length,
        coverage: Number(coverage.toFixed(2)),
      });

      const low = isLowQuality(query, merged, minCoverage);
      const payload: Record<string, unknown> = {
        query,
        provider: bestSingle.provider,
        engines: usable.map((u) => u.provider),
        count: merged.length,
        coverage: Number(coverage.toFixed(2)),
        results: merged,
      };
      if (failures.length > 0) payload.tried = failures;
      if (low) {
        payload.lowConfidence = true;
        payload.note =
          `结果与关键词匹配度只有 ${Math.round(coverage * 100)}%，可能不是你要找的。` +
          "建议换更具体的关键词（保留完整人名/机构名），或指定 provider=baidu 再试一次；" +
          "拿到结果后务必用 web_fetch 打开原文核对，不要仅凭标题下结论。";
      }

      ctx.logger("search.done", {
        query,
        provider: bestSingle.provider,
        count: merged.length,
        coverage: Number(coverage.toFixed(2)),
        low,
        ms: Date.now() - started,
      });

      const value = JSON.stringify(payload);
      if (useCache) CACHE.set(cacheKey, { at: Date.now(), value });
      return { content: value };
    },
  };
}

/** 默认实例：按 query 语种自动选引擎 */
export const webSearchTool: ToolDefinition = createWebSearchTool();
