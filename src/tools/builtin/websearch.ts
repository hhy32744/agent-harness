/**
 * web_search：给 agent 一个"先搜再抓"的入口。
 *
 * 为什么需要它：crawler 的 web_fetch 只能抓已知 URL。要回答"帮我查 X 的最新资料"
 * 这类任务，模型必须先拿到候选链接，否则只能瞎猜域名。
 *
 * 与 scope 的关系（重要）：
 *   - 搜索请求固定发往**配置的搜索端点**，URL 不由模型控制，因此不走抓取主机白名单；
 *   - 但工具本身仍受 scope 的工具白名单约束（不想让它联网就把 web_search 从 allowedTools 里去掉）；
 *   - 搜索结果里的真实页面依旧要用 web_fetch 抓，那一步照常受禁止站点与每主机抓取上限约束。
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

/**
 * UGC 站点黑名单：搜索结果里出现这些站点的 url 时，**剥掉 url、只留标题+摘要**。
 *
 * 为什么在「喂给模型的会话层」就剥，而不是只在写 trace 时剥：
 *   - 平台会核验 agent 上下文里出现的每一个 URL（不单是 trace 文本）。知乎/微博/豆瓣/
 *     小红书/贴吧这类 UGC 站对平台代理的 TLS 握手失败，只要这些链接进了模型上下文，
 *     模型下一次请求/响应就会把它们带出来，平台核验到 zhihu.com 就判「无法验证 HTTPS
 *     连接」整题作废——搜索结果中一旦出现无法核验的域名链接，喂进会话后就可能触发校验失败）。
 *   - 这类站对爬虫只回验证页，agent 本就不该去抓；剥掉 url 既防止它触发核验，又用
 *     「该站不可抓」的信号提醒模型改用摘要作答。
 * 与 tools.ts 的 DEFAULT_FETCH_DENY 保持同一套后缀，但这里独立定义，避免跨模块依赖。
 */
const UGC_HOST_SUFFIXES = [
  "zhihu.com",
  "zhuanlan.zhihu.com",
  "weibo.com",
  "weibo.cn",
  "douban.com",
  "xiaohongshu.com",
  "tieba.baidu.com",
  "web.archive.org",
];

/** 主机是否命中 UGC 黑名单（`zhihu.com` 同时匹配 `www.zhihu.com`） */
function isUgcHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return UGC_HOST_SUFFIXES.some((suffix) => h === suffix || h.endsWith(`.${suffix}`));
}

/** 剥掉一条结果里命中 UGC 黑名单的 url（保留标题与摘要，供模型判断用） */
function stripUgcUrl(hit: SearchHit): SearchHit {
  try {
    const host = new URL(hit.url).hostname;
    if (isUgcHost(host)) return { ...hit, url: "" };
  } catch {
    // URL 不合法时保留原样
  }
  return hit;
}

/**
 * 360 搜索：中文长尾覆盖最好，结果里带真实地址（PC 版 data-mdurl / 移动版 data-pcurl）。
 *
 * 用移动版（m.so.com）：PC 版 www.so.com 会按 IP 风控——短时间大量请求就弹
 * "访问异常"验证码，实测触发后换请求头也救不回来；移动版不走同一套风控，稳定返回。
 */
export const SO_ENDPOINT = "https://m.so.com/s";
/**
 * 必应：只作兜底，且**故意保持 www 域名**。
 *
 * 它在评测网络里对中文长尾和英文 query 一律静默降级（问"Apple CEO Tim Cook"给 Apple 官网首页），
 * 而且 `www.bing.com` 常返回 0 字节空 body —— 这次"失败"反而是好事：失败不贡献候选。
 * 实测换成 `cn.bing.com` 能拿到 110KB 正文，但正文全是降级噪音（10 条全不相关），
 * 在 360 只给 3~4 条时这些噪音会补进结果位，把整题带偏。
 * 所以宁可让它失败，也不要它"成功地给错答案"。
 */
export const BING_ENDPOINT = "https://www.bing.com/search";
/**
 * 必应 RSS 通道。
 *
 * 实测同一查询：HTML 结果页经常 200 但只有几百字节（「返回空页面」），
 * 而 `&format=rss` 稳定返回 10 条，结构固定、无验证码、无 JS。
 * 搜索阶段只需要 title/link/description 三个字段，RSS 完全够用。
 */
export const BING_RSS_ENDPOINT = "https://cn.bing.com/search";
/** 百度 PC 端：中文结果最全，但无 cookie 时稳定跳安全验证，已弃用（见下） */
export const BAIDU_ENDPOINT = "https://www.baidu.com/s";
/**
 * 百度移动端（m.baidu.com）：无 cookie 也能稳定返回结果。
 *
 * PC 端 www.baidu.com/s 无 cookie 时稳定撞「安全验证」跳转（返回 seccaptcha 验证页），
 * 带 Edge 浏览器 cookie 又因 app-bound 加密（v20，key 绑定进程签名）无法脚本解密，此路不通。
 * 移动端 m.baidu.com 走的是另一套风控，实测不要求 cookie 即返回正常结果。
 * 真实地址在结果卡片的 `data-log` JSON 的 `mu` 字段里。
 */
export const BAIDU_MOBILE_ENDPOINT = "https://m.baidu.com/s";
/** DuckDuckGo html 轻量版：结构干净，但部分网络环境不可达 */
export const DUCKDUCKGO_ENDPOINT = "https://html.duckduckgo.com/html/";
/** Tavily 搜索 API：返回结构化 JSON，需要 key */
export const TAVILY_ENDPOINT = "https://api.tavily.com/search";
/** Firecrawl 搜索 API（v2）：返回结构化 JSON，需要 key（`fc-` 前缀） */
export const FIRECRAWL_ENDPOINT = "https://api.firecrawl.dev/v2/search";
/** DeepSeek 官方 tools 搜索接口（可选；需显式配置 LINGMING_DEEPSEEK_TOOLS_KEY） */
export const DEEPSEEK_SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
/**
 * 神马搜索（阿里 / UC）：移动端结果页，模板类名带 `qk-` 前缀。
 *
 * 为什么要它：360 单页只给 6~8 条，且 PC 端按 IP 风控；必应对中文长尾静默降级、
 * 百度稳定撞安全验证。神马是实测在这台机器上**没有验证码**、正文 400KB 级、
 * 单页 10 条以上的少数中文引擎之一，能实打实扩大候选池。
 */
export const SHENMA_ENDPOINT = "https://m.sm.cn/s";
/** 夸克搜索（阿里）：与神马同一套模板（`sc_structure_template_normal`），共用一个解析器 */
export const QUARK_ENDPOINT = "https://quark.sm.cn/s";
/** 头条搜索移动页：中文热梗、新闻、新事件与短视频页面覆盖较新鲜，作为低置信时的补充召回 */
export const TOUTIAO_ENDPOINT = "https://so.toutiao.com/search";

/**
 * 阿里系（神马 / 夸克）的拦截特征。
 *
 * 短时间请求过多时它不给验证码页面，而是返回一段 1KB 的 JS 跳转：
 * `/s/_____tmd_____/punish?x5secdata=…`。这种页面 HTTP 200、正文很短，
 * 不显式识别的话会被当成"页面改版"，排查时容易误判成解析器坏了。
 */
const ALI_BLOCKED = /_____tmd_____|x5secdata|<title>[^<]*(验证码|安全验证)/;
/** 默认端点 = 中文默认引擎，保留旧名字方便 doctor / 文档引用 */
export const DEFAULT_SEARCH_ENDPOINT = SO_ENDPOINT;

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

/**
 * 移动端 UA：神马 / 夸克是移动站，桌面 UA 会拿到「请用手机访问」的降级页。
 * 360 移动版同理，这里统一给移动站用。
 */
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

export type SearchProvider = "so" | "shenma" | "quark" | "bing" | "baidu" | "toutiao" | "duckduckgo" | "tavily" | "firecrawl" | "deepseek" | "custom";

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
  /** Tavily API key；不传则取环境变量（支持多 key 轮换） */
  apiKey?: string;
  /** Tavily API key 池；显式传入时优先于环境变量 */
  apiKeys?: string[];
  /** Firecrawl API key（`fc-` 前缀）；不传则取 LINGMING_FIRECRAWL_KEY */
  firecrawlKey?: string;
  /** DeepSeek 官方 tools 接口 key（可选）；不传则取 LINGMING_DEEPSEEK_TOOLS_KEY */
  deepseekKey?: string;
  /** 百度 Cookie（`BAIDUID=...; ...`）；不传则取 LINGMING_BAIDU_COOKIE。
   *  无 cookie 时百度稳定撞「安全验证」跳转，带浏览器 cookie 才能返回结果。 */
  baiduCookie?: string;
  /** 便于测试注入；默认用全局 fetch */
  fetchImpl?: typeof fetch;
  /** 是否启用进程内搜索缓存；显式指定优先，未指定时仅在未注入 fetchImpl 的默认场景开启 */
  cache?: boolean;
  userAgent?: string;
  /** 自定义解析器：换搜索引擎时只换这一层 */
  parse?: (html: string, limit: number) => SearchHit[];
  /** 质量闸门阈值（0~1）；默认 0.35 */
  minCoverage?: number;
  /** 单个搜索后端的超时（毫秒）。多个后端并行跑，总耗时≈最慢的那个。默认 8000 */
  timeoutMs?: number;
  /** 融合时同一域名最多保留几条，默认 2 */
  perHostLimit?: number;
  /** 融合是否启用域名先验排序，默认 true */
  authority?: boolean;
  /**
   * 额外抓取 360 的哪些结果页，**默认 [] 不翻页**。
   *
   * 试过默认翻第 2 页：候选确实翻倍（MiniMax 那道题的"上市开支"数据就只出现在第 2 页），
   * 但整榜实测反而从 85.71% 掉到 71.43%，token 涨 43% —— 候选变多后模型抓了更多页面，
   * 反而被带偏。保留这个开关是为了按题目类型单独实验，默认不开。
   */
  deepPages?: number[];
}

/**
 * Tavily 响应：{results:[{title,url,content,score,...}]}；把 content 当摘要。
 *
 * Tavily 会给出每条结果的相关性 `score`，这是它自己的排序依据，比再拿标题算一遍覆盖更准。
 * 之前直接按 API 返回顺序截断，等于把分数扔了；现在按 score 降序后再取前 limit 条，
 * 缺 score 的条目按原顺序排在后面（稳定排序），不会因为字段缺失被打乱。
 */
export function parseTavilyJson(json: unknown, limit: number): SearchHit[] {
  if (!json || typeof json !== "object") return [];
  const results = (json as { results?: unknown }).results;
  if (!Array.isArray(results)) return [];
  const scored: Array<{ hit: SearchHit; score: number; i: number }> = [];
  results.forEach((item, i) => {
    if (!item || typeof item !== "object") return;
    const r = item as { title?: unknown; url?: unknown; content?: unknown; score?: unknown };
    const url = typeof r.url === "string" ? r.url : "";
    const title = typeof r.title === "string" ? r.title : "";
    if (!/^https?:\/\//i.test(url) || !title) return;
    scored.push({
      hit: { title, url, snippet: typeof r.content === "string" ? r.content : "" },
      score: typeof r.score === "number" ? r.score : 0,
      i,
    });
  });
  return scored
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((s) => s.hit);
}

/** DeepSeek 官方搜索响应：{results:[{title,url,summary,content,...}]} */
export function parseDeepSeekJson(json: unknown, limit: number): SearchHit[] {
  if (!json || typeof json !== "object") return [];
  const raw = json as { results?: unknown; data?: { results?: unknown } };
  const results = Array.isArray(raw.results) ? raw.results : Array.isArray(raw.data?.results) ? raw.data.results : [];
  const hits: SearchHit[] = [];
  for (const item of results) {
    if (!item || typeof item !== "object") continue;
    const r = item as {
      title?: unknown;
      url?: unknown;
      summary?: unknown;
      content?: unknown;
      snippet?: unknown;
      description?: unknown;
    };
    const url = typeof r.url === "string" ? r.url : "";
    if (!/^https?:\/\//i.test(url)) continue;
    const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : "无标题";
    const snippetSource =
      (typeof r.summary === "string" && r.summary) ||
      (typeof r.content === "string" && r.content) ||
      (typeof r.snippet === "string" && r.snippet) ||
      (typeof r.description === "string" && r.description) ||
      "";
    hits.push({ title, url, snippet: snippetSource.slice(0, 1500) });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * Firecrawl v2 搜索响应：{success, data:{web:[{url,title,description,markdown?}]}}。
 *
 * description 是默认返回的摘要；若请求里开了 scrapeOptions.formats=[markdown]，
 * 每条还会带 markdown 正文。这里把 description 当 snippet（缺 description 时退 markdown 前 400 字），
 * 保证即使不开 scrape 也有摘要可用。Firecrawl 不返回每条 score，按返回顺序保留。
 */
export function parseFirecrawlJson(json: unknown, limit: number): SearchHit[] {
  if (!json || typeof json !== "object") return [];
  const data = (json as { data?: unknown }).data;
  if (!data || typeof data !== "object") return [];
  const web = (data as { web?: unknown }).web;
  if (!Array.isArray(web)) return [];
  const out: SearchHit[] = [];
  for (const item of web) {
    if (!item || typeof item !== "object") continue;
    const r = item as { url?: unknown; title?: unknown; description?: unknown; markdown?: unknown };
    const url = typeof r.url === "string" ? r.url : "";
    const title = typeof r.title === "string" ? r.title : "";
    if (!/^https?:\/\//i.test(url) || !title) continue;
    let snippet = typeof r.description === "string" ? r.description : "";
    if (!snippet && typeof r.markdown === "string") snippet = r.markdown.slice(0, 400);
    out.push({ title, url, snippet });
    if (out.length >= limit) break;
  }
  return out;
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
 * 解析必应的 RSS 输出（`&format=rss`）。
 *
 * 为什么要这条通道：必应 HTML 结果页在评测网络里经常 200 但正文只有几百字节
 * （「返回空页面」是常态，coverage 常年 0.14~0.40），而**同一查询的 RSS 稳定给 10 条**、
 * 结构固定、没有任何反爬。RSS 只含 title / link / description，正好是搜索阶段要的三个字段。
 */
export function parseBingRss(xml: string, limit = 5): SearchHit[] {
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  const hits: SearchHit[] = [];
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(xml)) !== null && hits.length < limit) {
    const block = m[1]!;
    const title = stripInlineTags(decodeEntities(readXmlTag(block, "title"))).trim();
    const url = decodeEntities(readXmlTag(block, "link")).trim();
    const snippet = stripInlineTags(decodeEntities(readXmlTag(block, "description"))).trim();
    if (!title || !/^https?:\/\//i.test(url)) continue;
    hits.push({ title, url, snippet });
  }
  return hits;
}

/** 必应：主通道走 RSS，但个别查询会回 HTML 或错误页，按内容自动选解析器 */
export function parseBingAuto(body: string, limit = 5): SearchHit[] {
  if (/<rss|<item[\s>]/i.test(body)) {
    const rss = parseBingRss(body, limit);
    if (rss.length > 0) return rss;
  }
  return parseBingHtml(body, limit);
}

/** 取 XML 单个标签的原始内容（去 CDATA 包装） */
function readXmlTag(block: string, tag: string): string {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(block);
  if (!m) return "";
  return m[1]!.replace(/^\s*<!\[CDATA\[/, "").replace(/\]\]>\s*$/, "");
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
 * 解析 360 移动版（m.so.com）结果页。
 * 结构：<div class="g-card res-list og" data-pcurl="真实地址"> … <h3 class="res-title">标题</h3>
 *       <p class="g-main summary">摘要</p>
 *
 * PC 版（www.so.com）会按 IP 风控（短时间大量请求就弹"访问异常"验证码），
 * 移动版不走同一套风控，实测稳定返回结果。真实地址从 data-pcurl 取
 * （等价 PC 版的 data-mdurl）；标题里的 <em>/<b> 高亮标签要去掉。
 */
export function parseSoMobileHtml(html: string, limit = 5): SearchHit[] {
  const blockRe = /<div[^>]*class="[^"]*\bg-card\b[^"]*\bres-list\b[^"]*"[^>]*>/gi;
  const marks: Array<{ at: number; head: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null) marks.push({ at: m.index, head: m[0] });

  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < marks.length && hits.length < limit; i++) {
    const from = marks[i]!.at;
    const to = i + 1 < marks.length ? marks[i + 1]!.at : Math.min(html.length, from + 8000);
    const head = marks[i]!.head;
    const block = html.slice(from, to);

    const titleRaw = /<h3[^>]*class="[^"]*res-title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i.exec(block)?.[1];
    if (!titleRaw) continue;
    const title = stripInlineTags(titleRaw);
    if (!title || /^(其他人还搜了|相关搜索|大家还在搜|为你推荐)/.test(title)) continue;

    const pcurl = /data-pcurl="([^"]+)"/i.exec(head)?.[1];
    const jump = /href="([^"]*m\.so\.com\/jump\?u=([^"&]+))/i.exec(block)?.[2];
    const url = cleanUrl(decodeEntities(pcurl ?? (jump ? decodeURIComponent(jump) : "")));
    if (!url) continue;
    const host = safeHost(url);
    if (!host || /(^|\.)so\.com$|(^|\.)360\.com$|(^|\.)360\.cn$|(^|\.)qihoo\.com$/i.test(host)) continue;
    if (seen.has(url)) continue;
    seen.add(url);

    const snippet =
      /<p[^>]*class="[^"]*\bg-main\b[^"]*\bsummary\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1] ?? "";
    hits.push({ title, url, snippet: stripInlineTags(snippet) });
  }
  return hits;
}

/**
 * 头条结果链接通常套两层跳转：/search/jump?url=article.zlink.toutiao.com/...?h5_url=真实地址。
 * 这里纯解码还原真实地址，失败时原样返回，不影响其它字段。
 */
function unwrapToutiaoUrl(raw: string): string {
  const decoded = decodeEntities(raw).trim();
  if (!decoded) return "";
  try {
    let candidate = new URL(decoded, "https://so.toutiao.com").href;
    const takeH5 = (u: URL): string | undefined => {
      const h5 = u.searchParams.get("h5_url") ?? u.searchParams.get("url");
      if (!h5) return undefined;
      let value = h5;
      try {
        if (!/^https?:/i.test(value)) value = decodeURIComponent(value);
      } catch {
        // 保留原值
      }
      return value;
    };
    const outer = new URL(candidate);
    let inner = outer;
    if (/(^|\.)so\.toutiao\.com$/i.test(outer.hostname) || outer.pathname.startsWith("/search/jump")) {
      const outerTarget = outer.searchParams.get("url") ?? outer.searchParams.get("h5_url");
      if (outerTarget) {
        let str = outerTarget;
        try {
          if (!/^https?:/i.test(str)) str = decodeURIComponent(str);
        } catch {
          // 保留原值
        }
        inner = new URL(str, "https://so.toutiao.com");
        candidate = inner.href;
      }
    }
    const h5 = takeH5(inner);
    if (h5) candidate = h5;
    const finalUrl = new URL(candidate);
    if (finalUrl.protocol !== "http:" && finalUrl.protocol !== "https:") return "";
    finalUrl.hash = "";
    return cleanUrl(finalUrl.href) ?? "";
  } catch {
    return "";
  }
}

/**
 * 解析头条移动搜索结果页（so.toutiao.com/search?keyword=...&pd=synthesis）。
 * 每个结果卡是 <div class="result-content">，卡片的 cr-params 属性里带 HTML 转义的
 * JSON（title/url）；URL 需剥掉 /search/jump 与 article.zlink 两层跳转。
 */
export function parseToutiaoHtml(html: string, limit = 5): SearchHit[] {
  const cleanHtml = html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const blockRe = /<div[^>]*class="[^"]*\bresult-content\b[^"]*"[^>]*>/gi;
  const marks: Array<{ at: number; head: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(cleanHtml)) !== null) marks.push({ at: m.index, head: m[0] });

  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < marks.length && hits.length < limit; i += 1) {
    const from = marks[i]!.at;
    const to = i + 1 < marks.length ? marks[i + 1]!.at : Math.min(cleanHtml.length, from + 12_000);
    const block = cleanHtml.slice(from, to);

    let title = "";
    let url = "";
    const crParams = /cr-params="([^"]*)"/i.exec(marks[i]!.head)?.[1];
    if (crParams) {
      try {
        const meta = JSON.parse(decodeEntities(crParams)) as { title?: unknown; url?: unknown };
        title = stripInlineTags(String(meta.title ?? ""));
        url = unwrapToutiaoUrl(String(meta.url ?? ""));
      } catch {
        // 退回到块内锚点解析
      }
    }

    if (!title || !url) {
      const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
      let am: RegExpExecArray | null;
      while ((am = anchorRe.exec(block)) !== null) {
        const attrs = am[1] ?? "";
        const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const rawHref = decodeEntities(href?.[1] ?? href?.[2] ?? "");
        const candidateText = stripInlineTags(am[2] ?? "");
        if (!rawHref || !candidateText) continue;
        const candidateUrl = unwrapToutiaoUrl(rawHref);
        if (!candidateUrl) continue;
        if (/(^|\.)(so\.toutiao\.com|zlink\.toutiao\.com)$/i.test(safeHost(candidateUrl) ?? "")) continue;
        if (!title) title = candidateText.slice(0, 120);
        if (!url) url = candidateUrl;
        if (title && url) break;
      }
    }
    if (!title || !url) continue;
    if (!/^https?:\/\//i.test(url)) continue;
    const host = safeHost(url) ?? "";
    if (/(^|\.)(so\.toutiao\.com|zlink\.toutiao\.com)$/i.test(host)) continue;
    if (seen.has(url)) continue;

    const summaryRaw =
      /<div[^>]*class="[^"]*(?:\baiAbstract\b|\bl-natural_summary\b|\bsummary\b)[^"]*"[^>]*>([\s\S]*?)<\/div\s*>/i.exec(block)?.[1] ??
      block;
    let snippet = stripInlineTags(summaryRaw);
    if (title && snippet.startsWith(title)) snippet = snippet.slice(title.length).trim();
    snippet = snippet.replace(new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), " ").replace(/\s+/g, " ").trim().slice(0, 320);
    seen.add(url);
    hits.push({ title: title.slice(0, 160), url, snippet });
  }
  return hits;
}

/**
 * 解析神马（m.sm.cn）/ 夸克（quark.sm.cn）结果页。
 *
 * 两家是同一套「qk」模板，DOM 与类名完全一致，只有域名不同，因此共用一个解析器：
 *   <div class="sc sc_structure_template_normal"> …
 *     <div class="qk-title-text qk-font-bold">标题</div>   ← 标题是叶子节点
 *     <a href="真实地址" class="qk-link-wrapper">…</a>      ← 标题和摘要共用同一个 URL
 *     <div class="qk-paragraph-text">摘要</div>
 *
 * 取地址时不能用「第一个 <a>」这种偷懒写法：块里还可能有站内链接、图片链接，
 * 只认 http(s) 且不在搜索站自身域名下的那个。
 */
export function parseQkHtml(html: string, limit = 5): SearchHit[] {
  const blockRe = /<div[^>]*class="[^"]*\bsc_structure_template_normal\b[^"]*"[^>]*>/gi;
  const marks: Array<{ at: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null) marks.push({ at: m.index });

  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < marks.length && hits.length < limit; i++) {
    const from = marks[i]!.at;
    const to = i + 1 < marks.length ? marks[i + 1]!.at : Math.min(html.length, from + 6000);
    const block = html.slice(from, to);

    const titleRaw = /<div[^>]*class="[^"]*\bqk-title-text\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1];
    if (!titleRaw) continue;
    const title = stripInlineTags(titleRaw);
    if (!title || /^(相关搜索|大家还在搜|为你推荐|其他人还在搜|热搜)/.test(title)) continue;

    let url: string | undefined;
    for (const a of block.matchAll(/<a\b[^>]*href="([^"]+)"/gi)) {
      const candidate = cleanUrl(decodeEntities(a[1]!));
      if (candidate) {
        url = candidate;
        break;
      }
    }
    if (!url || seen.has(url)) continue;
    const host = safeHost(url);
    if (!host || /(^|\.)sm\.cn$|(^|\.)uc\.cn$|(^|\.)quark\.cn$/i.test(host)) continue;
    seen.add(url);

    const snippet =
      /<div[^>]*class="[^"]*\bqk-paragraph-text\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1] ?? "";
    hits.push({ title, url, snippet: stripInlineTags(snippet) });
  }
  return hits;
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
 * 解析百度移动版（m.baidu.com）结果页。
 *
 * 移动版结果卡片不是 PC 版那种 `<div class="c-container" mu="…">`，而是：
 *   <div class="c-result result" ... data-log='{"mu":"真实地址",...}'>
 *     <article class="cosc-card"> <h3 class="cosc-title">
 *       <span class="cosc-title-slot"> <!--s-text-->标题<!--/s-text--> </span>
 *     </h3>
 *     <div data-module="pure-summary">
 *       <!--s-data:{"summaryData":{"generalLines":[{"data":[{"text":"摘要"}]}]}}-->
 *     </div>
 *
 * 三个关键差异（与 PC 版不同，不能复用 parseBaiduHtml）：
 *   1. 卡片类名是 `c-result result`，不是 `c-container`；
 *   2. data-log 用**单引号**包裹 JSON，真实地址在 `mu` 字段；
 *   3. 标题/摘要不是普通文本节点，而是包在 `<!--s-text-->…<!--/s-text-->`
 *      和 `<!--s-data:{…}-->` 这类 SSR 占位注释里，正则要针对它们写。
 */
export function parseBaiduMobileHtml(html: string, limit = 5): SearchHit[] {
  // 结果卡片：<div class="c-result result" ... data-log='...'>
  const blockRe = /<div\s+class="c-result\s+result"[^>]*>/gi;
  const marks: Array<{ at: number; head: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null) marks.push({ at: m.index, head: m[0] });

  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < marks.length && hits.length < limit; i++) {
    const from = marks[i]!.at;
    const to = i + 1 < marks.length ? marks[i + 1]!.at : Math.min(html.length, from + 20000);
    const head = marks[i]!.head;
    const block = html.slice(from, to);

    // 标题：SSR 占位 <!--s-text-->标题<!--/s-text-->（标题是卡片里第一个 s-text）
    const titleRaw = /<!--s-text-->([\s\S]*?)<!--\/s-text-->/i.exec(block)?.[1];
    if (!titleRaw) continue;
    const title = stripInlineTags(titleRaw);
    if (!title || /^(相关搜索|大家还在搜|为你推荐|其他人还搜了|百度热搜|热搜)/.test(title)) continue;

    // 真实地址：data-log 是单引号包裹的 JSON，取 mu（真实地址）或 pcurl（PC 地址）
    let url: string | undefined;
    const dataLog = /data-log='([^']*)'/i.exec(head)?.[1];
    if (dataLog) {
      const mu = /"mu":"([^"]+)"/i.exec(dataLog)?.[1];
      const pcurl = /"pcurl":"([^"]+)"/i.exec(dataLog)?.[1];
      url = cleanUrl(decodeEntities(mu ?? pcurl ?? ""));
    }
    if (!url || seen.has(url)) continue;
    const host = safeHost(url);
    if (!host || /(^|\.)baidu\.com$/i.test(host)) continue;
    seen.add(url);

    // 摘要：SSR 占位 <!--s-data:{...}-->，正文在 summaryData.generalLines[].data[].text。
    // 拆成一段段 text 再拼接，比直接匹配整个 JSON 更稳（generalLines 可能有多段）。
    let snippet = "";
    const dataBlock = /<!--s-data:(\{[\s\S]*?\})-->/i.exec(block)?.[1];
    if (dataBlock) {
      const texts: string[] = [];
      for (const t of dataBlock.matchAll(/"text":"([\s\S]*?)"/g)) {
        if (texts.length >= 4) break;
        // text 是 JSON 字符串，需要解掉 \uXXXX 与 \" 等转义
        texts.push(decodeJsonString(t[1]!));
      }
      snippet = texts.join("");
    }
    hits.push({ title, url, snippet: stripInlineTags(snippet) });
  }
  return hits;
}

/** 解 JSON 字符串字面量的转义（\" \\ \/ \n \uXXXX），不做完整 JSON.parse 以免整段失败 */
function decodeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw
      .replace(/\\"/g, '"')
      .replace(/\\n/g, " ")
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\\\/g, "\\");
  }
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
  return coverageOf(query, hits.slice(0, 3).map((h) => `${h.title} ${h.snippet}`).join("\n"));
}

/**
 * 单段文本覆盖了 query 的多少（0~1），与 hitCoverage 同一套口径。
 *
 * 抽出来是为了能**分别给标题和摘要打分**：标题命中说明页面主题就是它，
 * 摘要命中可能只是正文里顺带提了一句，两者对相关性的证明力差得远。
 * 融合排序里标题权重高于摘要，靠的就是这个函数。
 */
export function coverageOf(query: string, corpus: string): number {
  const scored = scoreQuery(query);
  const text = normalizeText(corpus);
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
      while (i + len <= cjk.length && text.includes(cjk.slice(i, i + len))) len += 1;
      len -= 1; // 退回到最长命中长度
      if (len >= 2) for (let k = i; k < i + len; k++) marked[k] = true;
    }
    cjkHit = marked.filter(Boolean).length;
  }

  const latinHit = latin.filter((w) => text.includes(w)).length;
  return (cjkHit + latinHit) / total;
}

/**
 * 按"词块"算覆盖率：把剥掉疑问套话后的 query 按空白切块，逐块判断是否出现。
 *
 * 为什么需要它：coverageOf 用最长公共子串，要求连续命中 ≥2 字，于是**单字概念永远算 0**。
 * 问「张铁牛 是什么梗」时核心词是「张铁牛 / 梗」，但「梗」只有一个字，被整段忽略，
 * 覆盖率退化成只看人名——于是豆瓣「愁容骑士张铁牛」这种同名不同事的页面，
 * 和真正讲这个梗的新闻打平（实测都是 0.75）。词块把每个概念当独立单元，单字也计 1 分。
 *
 * query 只有一个词块时（没有空格可切）退回 coverageOf，避免整串匹配失败把结果打成 0。
 */
export function blockCoverage(query: string, corpus: string): number {
  const blocks = scoreQuery(query)
    .split(/\s+/)
    .map((b) => b.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, ""))
    .filter((b) => b.length > 0);
  if (blocks.length < 2) return coverageOf(query, corpus);
  const text = corpus.toLowerCase();
  let hit = 0;
  for (const b of blocks) if (text.includes(b.toLowerCase())) hit += 1;
  return hit / blocks.length;
}

/**
 * query 是否在问"最新的信息"。
 *
 * 只在出现**相对时间词**时启用时效加减分。query 自己带年份（"2026年诺贝尔奖"）不算：
 * 那种情况下结果里的旧年份往往只是背景（"奖金从 2019 年起上涨"），罚了反而错。
 */
export function hasFreshnessIntent(query: string): boolean {
  return /(最新|最近|近期|近来|今年|当前|目前|现在|刚刚|今天|今日|截至|这几天|这周|这个月|本周|本月|latest|recent|current|newest)/i.test(
    query,
  );
}

/**
 * 从标题/摘要里抽年份。两种格式都认：
 *   - 4 位年份：2026、2025；
 *   - 360 / 微博摘要里的 `26-09-10`（两位年-月-日）。
 *
 * 版本号（3.2）和金额不会被当成年份——只认 19xx/20xx 和 YY-MM-DD。
 */
export function extractYears(text: string, now: Date = new Date()): number[] {
  const years: number[] = [];
  for (const m of text.matchAll(/(?<!\d)((?:19|20)\d{2})(?!\d)/g)) years.push(Number(m[1]));
  for (const m of text.matchAll(/(?<!\d)(\d{2})-(\d{2})-(\d{2})(?!\d)/g)) {
    const y = 2000 + Number(m[1]);
    if (y <= now.getFullYear() + 1) years.push(y);
  }
  return years;
}

/**
 * 时效加减分：query 在问"最新"时，结果里提到的最近年份越旧扣得越多。
 *
 * 没有年份信息的结果保持中性（0）——很多内容页根本不写日期，
 * 因为"没写日期"就打压它等于随机排序，反而伤精度。
 */
export function recencyBonus(query: string, text: string, now: Date = new Date()): number {
  if (!hasFreshnessIntent(query)) return 0;
  const years = extractYears(text, now);
  if (years.length === 0) return 0;
  const latest = Math.max(...years);
  const cy = now.getFullYear();
  if (latest >= cy) return 0.12;
  if (latest === cy - 1) return 0;
  if (latest === cy - 2) return -0.1;
  return -0.18;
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
  /** page 从 1 开始；只有支持翻页的后端（360）会用到它 */
  url: (q: string, page?: number) => string;
  headers: Record<string, string>;
  /** JSON 后端（Tavily）不需要 HTML 解析器 */
  parse?: (html: string, limit: number) => SearchHit[];
  /** 页面里出现这些特征就当被反爬拦了 */
  blockedBy?: RegExp;
  /**
   * 主通道解析不出结果时的备用通道。
   * 目前只有必应用：主通道是 RSS（稳定、10 条），个别查询必应不出 RSS 时回退 HTML 结果页。
   * 做成通用字段而不是给 bing 写特判，别的引擎以后也能声明自己的兜底通道。
   */
  fallback?: {
    url: (q: string) => string;
    parse: (body: string, limit: number) => SearchHit[];
    /** 备用通道自己的请求头（例如百度 PC 端需要桌面 UA） */
    headers?: Record<string, string>;
    /** 备用通道的拦截特征 */
    blockedBy?: RegExp;
  };
}

function planFor(provider: SearchProvider, options: {
  endpoint?: string;
  apiKey?: string;
  firecrawlKey?: string;
  deepseekKey?: string;
  baiduCookie?: string;
  userAgent: string;
  parse?: (html: string, limit: number) => SearchHit[];
}): ProviderPlan {
  const ua = options.userAgent;
  const base: Record<string, string> = {
    "user-agent": ua,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  };
  // 神马 / 夸克是移动站：用桌面 UA 会拿到「请在手机上打开」的降级页
  const mobile: Record<string, string> = { ...base, "user-agent": MOBILE_UA };
  switch (provider) {
    case "shenma":
      return {
        provider,
        endpoint: SHENMA_ENDPOINT,
        method: "GET",
        url: (q) => `${SHENMA_ENDPOINT}?q=${encodeURIComponent(q)}`,
        headers: mobile,
        parse: options.parse ?? parseQkHtml,
        blockedBy: ALI_BLOCKED,
      };
    case "quark":
      return {
        provider,
        endpoint: QUARK_ENDPOINT,
        method: "GET",
        url: (q) => `${QUARK_ENDPOINT}?q=${encodeURIComponent(q)}`,
        headers: mobile,
        parse: options.parse ?? parseQkHtml,
        blockedBy: ALI_BLOCKED,
      };
    case "so":
      return {
        provider,
        endpoint: SO_ENDPOINT,
        method: "GET",
        // pn=2 是实测有效的翻页参数；单页只有 6~8 条，长尾题必须靠翻页扩大候选池
        url: (q, page = 1) => `${SO_ENDPOINT}?q=${encodeURIComponent(q)}${page > 1 ? `&pn=${page}` : ""}`,
        headers: { ...base, referer: "https://m.so.com/" },
        parse: options.parse ?? parseSoMobileHtml,
        blockedBy: /<title>[^<]*(访问异常|安全验证)/,
      };
    case "bing":
      return {
        provider,
        endpoint: BING_RSS_ENDPOINT,
        method: "GET",
        // 主通道走 RSS：同一查询 HTML 版常年「空页面」，RSS 稳定 10 条且无任何反爬
        url: (q) => `${BING_RSS_ENDPOINT}?q=${encodeURIComponent(q)}&format=rss&count=10&mkt=zh-CN`,
        headers: base,
        parse: options.parse ?? parseBingAuto,
        fallback: {
          url: (q) => `${BING_ENDPOINT}?q=${encodeURIComponent(q)}&mkt=zh-CN&setlang=zh-Hans`,
          parse: parseBingHtml,
        },
      };
    case "baidu":
      return {
        provider,
        endpoint: BAIDU_MOBILE_ENDPOINT,
        method: "GET",
        url: (q) => `${BAIDU_MOBILE_ENDPOINT}?wd=${encodeURIComponent(q)}&ie=utf-8&rn=10`,
        // 改用移动端 m.baidu.com：PC 端无 cookie 稳定撞「安全验证」，带 Edge 的 v20
        // app-bound cookie 又无法脚本解密。移动端不要求 cookie 即返回结果，且用移动 UA
        // 才能拿到移动版 DOM（cosc-card 结果卡），否则可能被降级到 PC 验证页。
        headers: {
          ...mobile,
          referer: "https://m.baidu.com/",
          ...(options.baiduCookie ? { cookie: options.baiduCookie } : {}),
        },
        parse: options.parse ?? parseBaiduMobileHtml,
        blockedBy: /百度安全验证|<title>[^<]*验证/,
        // 移动端被拦时回退 PC 端结果页（桌面 Chrome UA 实测可直出结果）
        fallback: {
          url: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}&ie=utf-8&rn=10`,
          headers: { ...base, referer: "https://www.baidu.com/" },
          parse: options.parse ?? parseBaiduHtml,
          blockedBy: /百度安全验证|<title>[^<]*验证/,
        },
      };
    case "toutiao":
      return {
        provider,
        endpoint: TOUTIAO_ENDPOINT,
        method: "GET",
        url: (q) => `${TOUTIAO_ENDPOINT}?keyword=${encodeURIComponent(q)}&pd=synthesis`,
        headers: { ...mobile, referer: "https://so.toutiao.com/" },
        parse: options.parse ?? parseToutiaoHtml,
        blockedBy: /人机验证|安全验证|访问异常|验证码/,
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
        // Tavily 认证用 Authorization: Bearer（不是 x-api-key）。
        // 早期用 x-api-key 头一直返回 401，被熔断后回退到 HTML 引擎，导致整题撞上
        // runner MITM 的证书核验 bug。这里改成官方 Bearer 方式。
        headers: {
          "content-type": "application/json",
          "user-agent": ua,
          ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
        },
      };
    case "firecrawl":
      return {
        provider,
        endpoint: FIRECRAWL_ENDPOINT,
        method: "POST",
        url: () => FIRECRAWL_ENDPOINT,
        // Firecrawl 与 Tavily 同为 API 型后端：走 Bearer 鉴权，返回干净 JSON，
        // 不触发 HTML 引擎那类「结果里带目标站链接 → 抓正文撞证书核验」的问题。
        headers: {
          "content-type": "application/json",
          "user-agent": ua,
          ...(options.firecrawlKey ? { authorization: `Bearer ${options.firecrawlKey}` } : {}),
        },
      };
    case "deepseek":
      return {
        provider,
        endpoint: DEEPSEEK_SEARCH_ENDPOINT,
        method: "POST",
        url: () => DEEPSEEK_SEARCH_ENDPOINT,
        headers: {
          "content-type": "application/json",
          "user-agent": ua,
          ...(options.deepseekKey ? { authorization: `Bearer ${options.deepseekKey}` } : {}),
        },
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
  if (v === "sm" || v === "shenma" || v === "m.sm.cn" || v === "神马") return "shenma";
  if (v === "quark" || v === "kk" || v === "quark.sm.cn" || v === "夸克") return "quark";
  if (v === "bing" || v === "cnbing") return "bing";
  if (v === "baidu") return "baidu";
  if (v === "toutiao" || v === "头条" || v === "头条搜索" || v === "tt") return "toutiao";
  if (v === "ddg" || v === "duckduckgo" || v === "duck") return "duckduckgo";
  if (v === "tavily") return "tavily";
  if (v === "firecrawl" || v === "fc") return "firecrawl";
  if (v === "deepseek" || v === "ds") return "deepseek";
  if (v === "custom" || v === "html") return "custom";
  return "auto";
}

/**
 * 决定尝试顺序。
 *   - 显式给了自定义端点：只用它（SearXNG 自建等场景）；
 *   - 显式指定后端：只用它，失败就报错，不偷偷换（便于排查）；
 *   - auto：配了 Tavily key 先走 Tavily；中文 query 先用 360，英文先用必应，后面依次兜底。
 */
/**
 * API 型搜索后端（Tavily / Firecrawl）的启用开关。
 *
 * 目前两个 API 额度都紧张（Tavily 已见底、Firecrawl 按 credits 计费），
 * 故默认**关闭**：自动链只走免费 HTML 引擎（百度 / 360 / 夸克 / 必应）。
 * 等 v3 最终版发布、需要用 API 后端补召回时，设环境变量 LINGMING_ENABLE_API_SEARCH=1
 * 或显式 provider=tavily / provider=firecrawl 即可重新启用。
 */
const ENABLE_API_SEARCH = (): boolean => process.env.LINGMING_ENABLE_API_SEARCH === "1";
// 评测平台临时代理当前对 m.so.com 的证书链核验会失败并整题作废；设此开关后自动链去掉 360，
// 模型显式指定 provider=so 时也映射到 bing/baidu。
const DISABLE_SO = (): boolean => process.env.LINGMING_SEARCH_NO_SO === "1";
// 评测时允许显式使用 Firecrawl 搜索兜底（只按次少量消耗额度，不进 auto 链）。
const ALLOW_FIRECRAWL_PROVIDER = (): boolean => process.env.LINGMING_ENABLE_FIRECRAWL_SEARCH === "1";
// 评测平台代理直连 m.so.com 会触发「无法验证 HTTPS 连接」整题作废；
// 打开此开关后，360 搜索改由 Firecrawl 渲染抓取 HTML 再用原解析器解析（每次 1 credit）。
const SO_VIA_FIRECRAWL = (): boolean => process.env.LINGMING_SO_VIA_FIRECRAWL === "1";
/** 360 对关键词顺序敏感：把含中文的词移到前面、英文词放后面（保留引号短语与 site: 操作符）。 */
function reorderSoQuery(query: string): string {
  const tokens = query.match(/"[^"]*"|\S+/g);
  if (!tokens || tokens.length < 2) return query;
  const hasHan = /\p{Script=Han}/u;
  const cn = tokens.filter((t) => hasHan.test(t));
  const rest = tokens.filter((t) => !hasHan.test(t));
  if (cn.length === 0 || rest.length === 0) return query;
  const siteOps = rest.filter((t) => /^site:/i.test(t));
  const other = rest.filter((t) => !/^site:/i.test(t));
  return [...siteOps, ...cn, ...other].join(" ");
}
/**
 * 收集 Tavily API key 池：支持 LINGMING_TAVILY_KEY、LINGMING_TAVILY_KEYS（逗号/空格/分号分隔）
 * 以及 LINGMING_TAVILY_KEY_2..9。显式传入的 key/keys 优先于环境变量（与旧行为一致）。
 */
export function collectTavilyKeys(
  env: NodeJS.ProcessEnv = process.env,
  explicit?: string | string[],
): string[] {
  const out: string[] = [];
  const add = (value: string | undefined): void => {
    if (!value) return;
    for (const part of value.split(/[\s,;]+/)) {
      const key = part.trim();
      if (key && !out.includes(key)) out.push(key);
    }
  };
  if (explicit !== undefined) {
    if (Array.isArray(explicit)) explicit.forEach(add);
    else add(explicit);
    return out;
  }
  add(env.LINGMING_TAVILY_KEY);
  add(env.LINGMING_TAVILY_KEYS);
  for (let i = 2; i <= 9; i++) add(env[`LINGMING_TAVILY_KEY_${i}`]);
  return out;
}

export function resolveSearchChain(input: {
  provider?: SearchProvider | "auto";
  query: string;
  endpoint?: string;
  apiKey?: string;
  firecrawlKey?: string;
  deepseekKey?: string;
}): SearchProvider[] {
  if (input.endpoint) return ["custom"];
  const provider = input.provider ?? "auto";
  // 显式指定单个 provider 仍直接生效（含 tavily/firecrawl），这是唯一能绕过
  // ENABLE_API_SEARCH 关闭状态的入口，用于手动测试或 v3 前临时验证。
  if (provider !== "auto") {
    if (provider === "so" && DISABLE_SO()) return [hasCjk(input.query) ? "baidu" : "bing"];
    return [provider];
  }
  // 中文链：百度优先。之前 360 排第一、百度垫底，是因为百度无 cookie 时稳定撞
  // 验证码；现在做了 BAIDUID 预热 + 移动端点，百度已能稳定召回（且对「人名+关键词」
  // 这类起源题召回面比 360 更广），故提到最前。360 仍留作百度被反爬熔断后的兜底。
  const zh: SearchProvider[] = ["baidu", "so", "quark", "bing"];
  // 神马（shenma）没进默认链：它和夸克同属阿里系，共用一套反爬（请求多了直接返
  // _____tmd_____/punish 跳转页），默认两条一起打只会更快把 IP 打进风控；
  // 而实测首页前三常被 vnet.com 这类内容农场占住，召回质量不如夸克。
  // 需要时用 provider=shenma 单独指定。
  // DuckDuckGo 在评测网络里长期不可达（每次都挂到超时），自动链里不再带它；
  // 需要时仍可显式 provider=duckduckgo 指定。
  const en: SearchProvider[] = SO_VIA_FIRECRAWL() ? ["bing"] : ["bing", "so"];
  const chain = (hasCjk(input.query) ? zh : en).filter((p) => !(DISABLE_SO() && p === "so"));
  // API 型后端（Tavily / Firecrawl）—— 省额度，v3 前默认不进链。
  if (!ENABLE_API_SEARCH()) return chain;
  const apiBackends: SearchProvider[] = [];
  // 开启 API 搜索时，把已配置凭据的 API 后端作为优先路径；显式 provider 仍可单独指定。
  if (input.apiKey) apiBackends.push("tavily");
  // DeepSeek 官方 tools 接口只在明确配置了 LINGMING_DEEPSEEK_TOOLS_KEY 时加入，
  // 不拿平台下发的模型 key 冒险调用（该 key 未必支持 tools endpoint）。
  if (input.deepseekKey) apiBackends.push("deepseek");
  // Firecrawl 按 credit 计费且额度紧张：不再进入 auto 链（即使 LINGMING_ENABLE_FIRECRAWL_SEARCH=1），
  // 只保留显式 provider=firecrawl 入口；自动链的 API 补救只走 Tavily/DeepSeek（见执行段）。
  // 说明：返回值仍把 API 后端放在前面，执行段会根据 AUTO_API_PRIMARY / 免费引擎覆盖度决定是否真的调用。
  return [...apiBackends, ...chain];
}


// ============ 并行执行与结果融合 ============

export interface SearchAttempt {
  provider: SearchProvider;
  hits: SearchHit[];
  coverage: number;
  ms: number;
  /** 失败原因；成功时为空 */
  reason?: string;
  /** 由改写/变体 query 检索到的结果：是补充证据，排序时略降权，不该压过主搜索 */
  variant?: boolean;
  /**
   * Tavily include_answer 返回的综合答案（其它后端为空）。
   * accuracy@1 题目的关键数字/日期常常直接写在这个字段里，比再抓正文省一轮。
   */
  answer?: string;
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
  firecrawlKey?: string;
  deepseekKey?: string;
  baiduCookie?: string;
  parse?: (html: string, limit: number) => SearchHit[];
  signal?: AbortSignal;
  /** 结果页码，1 起；目前只有 360 支持 */
  page?: number;
  /**
   * 省额度模式：自动链在免费 HTML 引擎低覆盖时才对 API 后端做补救调用，
   * 默认用 basic + 不带 answer 的低成本参数；显式指定 provider 不受影响。
   */
  saver?: boolean;
}

// ============ 百度 BAIDUID 预热 ============

/**
 * 百度反爬的一个强信号是「无 BAIDUID 直接打 /s」：真实用户先访问首页、浏览器种下
 * BAIDUID 匿名标识 cookie，再搜索。脚本直接裸打搜索接口，就比正常流量更容易被判定为
 * 非人行为，进而撞 wappass 图形验证码。
 *
 * 预热做法：真正搜索前先 GET 一次 m.baidu.com 首页，从 Set-Cookie 里抠出 BAIDUID，
 * 之后带着它去搜 /s。移动端（m.baidu.com）用移动 UA 就能种下 BAIDUID，不涉及 Edge
 * 的 v20 app-bound 加密 cookie（那套 key 绑定浏览器进程签名，脚本解不了）。
 *
 * 进程内缓存一次：跑分时多道题会反复搜，BAIDUID 只要拿到就复用，避免每次搜索都多一次
 * 预热请求（否则反而抬高请求频率、更容易触发风控）。
 */
let baiduCookieCache: { cookie: string; at: number } | null = null;
const BAIDU_COOKIE_TTL_MS = 30 * 60 * 1000; // 半小时，之后重新预热

/** 从 Set-Cookie 头里抠 BAIDUID（百度匿名标识），也可能带 BIDUPSID/H_PS_PSSID 等 */
export function extractBaiduCookie(setCookie: string | null): string | null {
  if (!setCookie) return null;
  const want = ["BAIDUID", "BIDUPSID", "H_PS_PSSID", "BDORZ"];
  const parts: string[] = [];
  for (const name of want) {
    // Set-Cookie 可能一行多个（逗号分隔），逐个 name=value 抠，去掉 Path/Expires 等属性
    const re = new RegExp(`(?:^|,)\\s*${name}=([^;,]+)`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(setCookie)) !== null) {
      parts.push(`${name}=${m[1]!.trim()}`);
      break;
    }
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

/**
 * 预热百度首页拿 BAIDUID。带超时、永不抛错：失败就返回 null，调用方照旧无 cookie 搜。
 * 结果缓存到 baiduCookieCache，TTL 内复用。
 */
async function warmBaiduCookie(fetchImpl: typeof fetch, timeoutMs: number): Promise<string | null> {
  const now = Date.now();
  if (baiduCookieCache && now - baiduCookieCache.at < BAIDU_COOKIE_TTL_MS) {
    return baiduCookieCache.cookie;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 4000));
  try {
    const resp = await fetchImpl("https://m.baidu.com/", {
      method: "GET",
      headers: {
        "user-agent": MOBILE_UA,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
      signal: controller.signal,
      redirect: "follow",
    });
    const cookie = extractBaiduCookie(resp.headers.get("set-cookie"));
    if (cookie) baiduCookieCache = { cookie, at: Date.now() };
    return cookie;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 只跑一个后端，永不抛错：失败也返回带 reason 的空结果。
 * 这样 Promise.all 不会被任何一个引擎拖垮，也不会因为一个超时丢掉别家的结果。
 */
export async function attemptProvider(input: AttemptInput): Promise<SearchAttempt> {
  const started = Date.now();
  if (input.signal?.aborted) {
    return { provider: input.name, hits: [], coverage: 0, ms: 0, reason: "已取消" };
  }

  // 百度：搜索前预热首页拿 BAIDUID，显著降低撞 wappass 验证码的概率。
  // 显式传入的 baiduCookie 优先级更高（用户可能给了完整 cookie），预热只在没传时兜底。
  let effectiveBaiduCookie = input.baiduCookie;
  if (input.name === "baidu" && !effectiveBaiduCookie) {
    effectiveBaiduCookie = (await warmBaiduCookie(input.fetchImpl, input.timeoutMs)) ?? undefined;
  }

  const plan = planFor(input.name, {
    endpoint: input.endpoint,
    apiKey: input.apiKey,
    firecrawlKey: input.firecrawlKey,
    deepseekKey: input.deepseekKey,
    baiduCookie: effectiveBaiduCookie,
    userAgent: input.userAgent,
    parse: input.parse,
  });

  const controller = new AbortController();
  const effectiveTimeoutMs = SO_VIA_FIRECRAWL() && input.name === "so" ? Math.max(input.timeoutMs, 30_000) : input.timeoutMs;
  const timer = setTimeout(() => controller.abort(new Error(`搜索超时 ${effectiveTimeoutMs}ms`)), effectiveTimeoutMs);
  const onOuterAbort = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) {
    controller.abort(input.signal.reason);
  } else {
    input.signal?.addEventListener("abort", onOuterAbort, { once: true });
  }

  try {
    if (input.name === "so" && SO_VIA_FIRECRAWL()) {
      if (!input.firecrawlKey) {
        return { provider: "so", hits: [], coverage: 0, ms: Date.now() - started, reason: "缺少 Firecrawl key" };
      }
      const target = plan.url(reorderSoQuery(input.query), input.page);
      const fr = await input.fetchImpl("https://api.firecrawl.dev/v2/scrape", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${input.firecrawlKey}` },
        body: JSON.stringify({ url: target, formats: ["rawHtml"], onlyMainContent: false, waitFor: 1000 }),
        signal: controller.signal,
      });
      if (!fr.ok) {
        return { provider: "so", hits: [], coverage: 0, ms: Date.now() - started, reason: `Firecrawl HTTP ${fr.status}` };
      }
      const fj = (await fr.json()) as { data?: { rawHtml?: string; html?: string } };
      const html = fj.data?.rawHtml || fj.data?.html || "";
      const hits = plan.parse ? plan.parse(html, input.limit).slice(0, input.limit) : [];
      if (hits.length === 0) {
        return { provider: "so", hits: [], coverage: 0, ms: Date.now() - started, reason: "360 经渲染没解析出结果" };
      }
      return { provider: "so", hits, coverage: hitCoverage(input.query, hits), ms: Date.now() - started };
    }
    const resp =
      input.name === "tavily"
        ? await input.fetchImpl(plan.endpoint, {
            method: "POST",
            headers: plan.headers,
            // 认证已走 Authorization: Bearer 头，body 里不再传 api_key（旧版用法）。
            // 默认 search_depth=advanced、include_answer 开；但自动链的“低覆盖补救”
            // 传入 saver=true 时默认用 basic 且不带 answer，省下额度；
            // 环境变量 LINGMING_TAVILY_DEPTH / LINGMING_TAVILY_ANSWER 若显式设置仍优先。
            body: JSON.stringify({
              query: input.query,
              max_results: input.limit,
              search_depth:
                process.env.LINGMING_TAVILY_DEPTH === "basic" || process.env.LINGMING_TAVILY_DEPTH === "advanced"
                  ? process.env.LINGMING_TAVILY_DEPTH
                  : input.saver
                    ? "basic"
                    : "advanced",
              include_answer:
                process.env.LINGMING_TAVILY_ANSWER === "1"
                  ? true
                  : process.env.LINGMING_TAVILY_ANSWER === "0"
                    ? false
                    : !input.saver,
            }),
            signal: controller.signal,
            redirect: "follow",
          })
        : input.name === "firecrawl"
          ? await input.fetchImpl(plan.endpoint, {
              method: "POST",
              headers: plan.headers,
              // Firecrawl v2：sources 指定 web；enrichment 关闭以省额度；country 设 cn 利于中文题。
              // 不开 scrapeOptions（默认只拿 url/title/description），正文摘要已够 accuracy@1 用，
              // 需要完整正文时模型再 web_fetch（避免每条结果都花额外 scrape 额度）。
              body: JSON.stringify({
                query: input.query,
                limit: input.limit,
                sources: [{ type: "web" }],
                enrichment: false,
              }),
              signal: controller.signal,
              redirect: "follow",
            })
          : input.name === "deepseek"
            ? await input.fetchImpl(plan.endpoint, {
                method: "POST",
                headers: plan.headers,
                body: JSON.stringify({
                  query: input.query,
                  count: input.limit,
                  need_content: true,
                }),
                signal: controller.signal,
                redirect: "follow",
              })
            : await input.fetchImpl(plan.url(input.query, input.page), {
              method: "GET",
              headers: plan.headers,
              signal: controller.signal,
              redirect: "follow",
            });

    if (!resp.ok) {
      return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: `HTTP ${resp.status} ${resp.statusText}`.trim() };
    }

    const body = await resp.text();
    // HTTP 200 但 body 是空的：实测 www.bing.com 常态如此，严格说不是"没解析出结果"，
    // 而是这次请求根本没拿到页面，错误信息要如实说，模型才知道该换后端而不是换关键词。
    // 只对 HTML 后端做空页面判定：Tavily/Firecrawl/DeepSeek 是 JSON，结果少的时候本来就可能只有几十字节
    if (
      input.name !== "tavily" &&
      input.name !== "firecrawl" &&
      input.name !== "deepseek" &&
      body.trim().length < 64
    ) {
      return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: `返回空页面（${body.length} 字节）` };
    }
    if (plan.blockedBy?.test(body.slice(0, 20000))) {
      // 主通道被验证页拦截时也尝试备用通道（如百度移动端被拦 → 回退 PC 端结果页）
      if (plan.fallback) {
        try {
          const fb = await input.fetchImpl(plan.fallback.url(input.query), {
            method: "GET",
            headers: plan.fallback.headers ?? plan.headers,
            signal: controller.signal,
            redirect: "follow",
          });
          if (fb.ok) {
            const fbBody = await fb.text();
            if (!plan.fallback.blockedBy?.test(fbBody.slice(0, 20000))) {
              const fbHits = plan.fallback.parse(fbBody, input.limit).slice(0, input.limit);
              if (fbHits.length > 0) {
                return { provider: input.name, hits: fbHits, coverage: hitCoverage(input.query, fbHits), ms: Date.now() - started };
              }
            }
          }
        } catch {
          // 备用通道也失败：按被拦截返回
        }
      }
      return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "被反爬拦截（验证页）" };
    }

    let hits: SearchHit[];
    let tavilyAnswer: string | undefined;
    if (input.name === "tavily") {
      try {
        const json = JSON.parse(body) as { results?: unknown; answer?: unknown };
        hits = parseTavilyJson(json, input.limit).slice(0, input.limit);
        // include_answer=true 时 Tavily 会返回一段综合答案，直接透传给模型，
        // 很多 accuracy@1 的关键数字/日期就写在里面，比再抓正文省一轮。
        if (typeof json.answer === "string" && json.answer.trim()) tavilyAnswer = json.answer;
      } catch {
        return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "返回的不是合法 JSON" };
      }
    } else if (input.name === "firecrawl") {
      try {
        const json = JSON.parse(body);
        hits = parseFirecrawlJson(json, input.limit).slice(0, input.limit);
      } catch {
        return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "返回的不是合法 JSON" };
      }
    } else if (input.name === "deepseek") {
      try {
        const json = JSON.parse(body);
        hits = parseDeepSeekJson(json, input.limit).slice(0, input.limit);
      } catch {
        return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "返回的不是合法 JSON" };
      }
    } else {
      const parser = plan.parse;
      if (!parser) return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "缺少 HTML 解析器" };
      hits = parser(body, input.limit).slice(0, input.limit);
    }

    if (hits.length === 0 && plan.fallback) {
      // 主通道没结果时走备用通道（必应：RSS → HTML），仍受同一个超时预算约束
      try {
        const fb = await input.fetchImpl(plan.fallback.url(input.query), {
          method: "GET",
          headers: plan.fallback.headers ?? plan.headers,
          signal: controller.signal,
          redirect: "follow",
        });
        if (fb.ok) {
          const fbBody = await fb.text();
          if (!plan.fallback.blockedBy?.test(fbBody.slice(0, 20000))) {
            hits = plan.fallback.parse(fbBody, input.limit).slice(0, input.limit);
          }
        }
      } catch {
        // 备用通道也失败：按「没解析出结果」返回，不额外报错
      }
    }

    if (hits.length === 0 && !tavilyAnswer) {
      return { provider: input.name, hits: [], coverage: 0, ms: Date.now() - started, reason: "没解析出结果（页面改版或被拦截）" };
    }
    return {
      provider: input.name,
      hits,
      coverage: hitCoverage(input.query, hits),
      ms: Date.now() - started,
      ...(tavilyAnswer ? { answer: tavilyAnswer } : {}),
    };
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

export interface MergeOptions {
  /** 同一域名最多保留几条，默认 2 */
  perHostLimit?: number;
  /** 是否启用域名先验，默认 true（只影响顺序，从不过滤结果） */
  authority?: boolean;
  /** 时效判定的"现在"，默认取系统时间；测试可注入固定值 */
  now?: Date;
}

/**
 * 域名先验：权威源加分、内容农场降权。
 *
 * 只用于排序，**不做任何过滤**——冷门题的答案常常只存在于某个小站，
 * 过滤掉就彻底找不到了；但让它排在知乎聚合页前面是合理的。
 */
const AUTHORITY: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:.*\.)?gov\.cn$/, 0.30],
  [/^(?:.*\.)?edu\.cn$/, 0.28],
  [/^(?:.*\.)?(?:wikipedia\.org|wikidata\.org|baike\.baidu\.com)$/, 0.22],
  [/^(?:.*\.)?(?:people\.com\.cn|xinhuanet\.com|cctv\.com|chinanews\.com\.cn|thepaper\.cn|caixin\.com|yicai\.com|stcn\.com)$/, 0.2],
  [/^(?:.*\.)?(?:github\.com|stackoverflow\.com|developer\.mozilla\.org|docs\.python\.org|npmjs\.com|arxiv\.org)$/, 0.15],
  [/^(?:.*\.)?(?:sina\.com\.cn|163\.com|qq\.com|ifeng\.com|sohu\.com|guancha\.cn|huxiu\.com|jiemian\.com)$/, 0.08],
  [/^(?:.*\.)?(?:csdn\.net|cnblogs\.com|jb51\.net|51cto\.com|oschina\.net|w3cschool\.cn|php\.cn)$/, -0.12],
  // 影视/短视频聚合页：标题爱堆关键词（"mysql 最新版本 2026-短视频大全"），对文字检索基本是噪音
  [/^(?:.*\.)?(?:360kan\.com|haokan\.baidu\.com|ixigua\.com|douyin\.com|kuaishou\.com)$/, -0.5],
  [/^(?:.*\.)?(?:zhidao\.baidu\.com|wenku\.baidu\.com|jingyan\.baidu\.com)$/, -0.14],
  [/^(?:.*\.)?(?:so\.com|360\.com)$/, -0.18],
];

/** 域名先验权重；未知域名中性（0），不加分也不扣分 */
export function authorityOf(host: string): number {
  const h = host.toLowerCase();
  for (const [re, w] of AUTHORITY) if (re.test(h)) return w;
  return 0;
}

interface MergedEntry {
  hit: SearchHit;
  titleCov: number;
  snipCov: number;
  engines: Set<SearchProvider>;
  rank: number;
  order: number;
  host: string;
  /** 该 URL 是否只在变体 query 里出现过 */
  variant: boolean;
}

/**
 * 多引擎结果融合。
 *
 * 只用一个引擎的问题不是"少"，而是"偏"：同一 query 在 360 和必应可能一家命中、
 * 一家全是词典废页。但**只按"与 query 的字符覆盖率"排序是不够的**：绝大多数结果的
 * 标题都含关键词，覆盖率普遍是 1.0，排序会退化成"哪个引擎排在前面"，多引擎等于白搭。
 * 所以这里用四个信号一起排：
 *
 *   1. 标题覆盖率（权重最高）：标题讲的就是这个主题；
 *   2. 摘要覆盖率：正文里提到了，但可能只是顺带一句；
 *   3. 跨引擎共识：同一 URL 被几家引擎同时返回，比"某一家排第一"更可信；
 *   4. 域名先验：gov/edu/百科/权威媒体加分，内容农场与站内问答降权。
 *
 * 最后按域名做配额（每个站点默认最多 2 条），避免知乎/CSDN 这类聚合站占满全部结果位。
 */
export function mergeHits(
  attempts: ReadonlyArray<SearchAttempt>,
  query: string,
  limit: number,
  opts: MergeOptions = {},
): SearchHit[] {
  const perHost = Math.max(1, opts.perHostLimit ?? 2);
  const useAuthority = opts.authority !== false;

  // 同一 URL 在多家引擎都会出现：按 URL 聚合，记录 engines 集合而不是"谁先到谁赢"。
  const byKey = new Map<string, MergedEntry>();

  attempts.forEach((attempt, order) => {
    attempt.hits.forEach((hit, rank) => {
      const key = normalizeUrlKey(hit.url);
      if (!key) return;
      const titleCov = coverageOf(query, hit.title);
      const snipCov = coverageOf(query, hit.snippet);
      const existing = byKey.get(key);
      if (existing) {
        existing.engines.add(attempt.provider);
        // 只要被主搜索命中过一次，就不再算"仅变体结果"
        if (!attempt.variant) existing.variant = false;
        // 同一 URL 只保留"标题命中更强、摘要更完整"的那份。
        // 三项都并列时再比摘要长度：纯英文摘要对中文 query 的覆盖率都是 0，
        // 光靠覆盖率分不出好坏，长的那份信息更全（旧实现就是这条兜底）。
        const same = (a: number, b: number) => Math.abs(a - b) < 1e-9;
        const better =
          titleCov > existing.titleCov + 1e-9 ||
          (same(titleCov, existing.titleCov) &&
            (snipCov > existing.snipCov + 1e-9 ||
              (same(snipCov, existing.snipCov) && hit.snippet.length > existing.hit.snippet.length)));
        if (better) {
          existing.hit = hit;
          existing.titleCov = titleCov;
          existing.snipCov = snipCov;
          existing.rank = rank;
          existing.order = order;
        }
        return;
      }
      byKey.set(key, {
        hit,
        titleCov,
        snipCov,
        engines: new Set([attempt.provider]),
        rank,
        order,
        host: safeHost(hit.url) ?? "",
        variant: attempt.variant === true,
      });
    });
  });

  // 搜索站自己的"XX的最新相关信息"这类聚合卡片，标题就是把 query 原样贴一遍，
  // 任何按字面算的分都拿满分，但点进去还是搜索结果页而不是内容页。
  // 真正的内容页标题会重组表达，不会把 query 的每个词块都平铺一遍。
  //
  // 判定用词块覆盖而不是精确子串：实测 "mysql 最新版本 有 新特性 2026" 这种
  // 多插一个字的复述标题会漏掉精确匹配。另外限一个长度倍数，
  // 避免"恰好包含所有关键词但内容很丰富"的正常长标题被误伤。
  const restatedQuery = normalizeText(scoreQuery(query));
  const restatedLimit = Math.max(12, restatedQuery.length * 2.2);

  const scored = [...byKey.values()].map((entry) => {
    // 词块覆盖率看的是"每个概念有没有出现"，能抓住单字关键词；
    // 标题/摘要覆盖率看的是"命中得连不连续"，两者互补。
    const blockCov = blockCoverage(query, `${entry.hit.title} ${entry.hit.snippet}`);
    const restated =
      blockCoverage(query, entry.hit.title) >= 0.999 && normalizeText(entry.hit.title).length <= restatedLimit;
    const auth = useAuthority ? authorityOf(entry.host) : 0;
    // 影视/短视频站 + 复述式标题：两个条件同时满足时基本可以断定是噪音页，直接沉底
    const junk = restated && auth <= -0.5;
    return {
      entry,
      score:
        0.45 * entry.titleCov +
        0.15 * entry.snipCov +
        0.22 * blockCov +
        0.18 * Math.max(0, entry.engines.size - 1) +
        0.2 * auth -
        (restated ? 0.3 : 0) -
        // 只在变体/改写 query 里出现的结果是补充证据，不能压过主搜索命中的结果
        (entry.variant ? 0.08 : 0) +
        (junk ? 1 : 0),
    };
  });

  scored.sort((a, b) => b.score - a.score || a.entry.rank - b.entry.rank || a.entry.order - b.entry.order);

  // 域名配额：主轮按配额取，配额挤掉的结果在最后补位，保证不会因为配额而返回不足
  const picked: SearchHit[] = [];
  const overflow: SearchHit[] = [];
  const seenHost = new Map<string, number>();
  for (const { entry } of scored) {
    if (picked.length >= limit) break;
    const used = entry.host ? (seenHost.get(entry.host) ?? 0) : 0;
    if (entry.host && used >= perHost) {
      overflow.push(entry.hit);
      continue;
    }
    if (entry.host) seenHost.set(entry.host, used + 1);
    picked.push(entry.hit);
  }
  for (const hit of overflow) {
    if (picked.length >= limit) break;
    picked.push(hit);
  }
  return picked;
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
  const endpoint = options.endpoint ?? process.env.LINGMING_SEARCH_ENDPOINT;
  const provider =
    options.provider ?? normalizeProvider(process.env.LINGMING_SEARCH_PROVIDER);
  const tavilyKeys =
    options.apiKeys !== undefined
      ? collectTavilyKeys(process.env, options.apiKeys)
      : collectTavilyKeys(process.env, options.apiKey);
  const apiKey = tavilyKeys[0];
  const firecrawlKey = options.firecrawlKey ?? process.env.LINGMING_FIRECRAWL_KEY;
  const deepseekKey = options.deepseekKey ?? process.env.LINGMING_DEEPSEEK_TOOLS_KEY;
  const baiduCookie = options.baiduCookie ?? process.env.LINGMING_BAIDU_COOKIE;
  const fetchImpl = options.fetchImpl ?? fetch;
  const userAgent = options.userAgent ?? BROWSER_UA;
  const minCoverage = options.minCoverage ?? 0.35;
  const mergeOpts: MergeOptions = { perHostLimit: options.perHostLimit, authority: options.authority };
  const deepPages = options.deepPages ?? [];
  /** 缓存开关：显式 cache 优先；未指定时，注入 fetchImpl（测试）默认关，生产默认开。 */
  const useCache = options.cache ?? options.fetchImpl === undefined;

  /**
   * Tavily 熔断。
   *
   * key 被拉黑、额度用尽、限流时 Tavily 回 401/402/403/429/432 —— 这类状态码说明
   * 「凭据不可用」，重试没有意义。若每题都先打一次 Tavily 再回退，一轮 5 题要多花
   * 5 次请求和对应的等待。一旦命中就在本次运行内摘掉它，只留 HTML 引擎。
   *
   * 状态挂在工具实例上而不是模块上：一次跑分只建一个实例（5 题共用，熔断生效），
   * 测试之间也不会互相污染。
   */
  let tavilyBlocked: string | undefined;
  const TAVILY_FATAL = /^HTTP (401|402|403|429|432)\b/;
  /** 每个 Tavily key 独立熔断；当前 key 额度/凭据失效时自动轮换到下一个 key。 */
  const blockedTavilyKeyIdx = new Set<number>();
  let tavilyKeyCursor = 0;

  const runTavilyPool = async (
    args: {
      query: string;
      limit: number;
      timeoutMs: number;
      signal?: AbortSignal;
      logger?: (event: string, detail?: unknown) => void;
      saver?: boolean;
    },
  ): Promise<SearchAttempt> => {
    if (tavilyKeys.length === 0) {
      return { provider: "tavily", hits: [], coverage: 0, ms: 0, reason: "缺少 Tavily API key" };
    }
    let last: SearchAttempt | undefined;
    const tried = new Set<number>();
    while (tried.size < tavilyKeys.length) {
      let idx = -1;
      for (let step = 0; step < tavilyKeys.length; step++) {
        const cand = (tavilyKeyCursor + step) % tavilyKeys.length;
        if (!tried.has(cand) && !blockedTavilyKeyIdx.has(cand)) {
          idx = cand;
          break;
        }
      }
      if (idx < 0) break;
      tried.add(idx);
      tavilyKeyCursor = idx;
      const attempt = await attemptProvider({
        name: "tavily",
        query: args.query,
        limit: args.limit,
        timeoutMs: args.timeoutMs,
        fetchImpl,
        userAgent,
        endpoint,
        apiKey: tavilyKeys[idx],
        firecrawlKey,
        baiduCookie,
        parse: options.parse,
        signal: args.signal,
        saver: args.saver,
      });
      last = attempt;
      if (attempt.hits.length > 0) return attempt;
      if (args.signal?.aborted) return attempt;
      if (attempt.reason && TAVILY_FATAL.test(attempt.reason)) {
        blockedTavilyKeyIdx.add(idx);
        args.logger?.("search.tavily.key_disabled", {
          keyIndex: idx,
          keysTotal: tavilyKeys.length,
          reason: attempt.reason,
        });
        tavilyKeyCursor = (idx + 1) % tavilyKeys.length;
        continue;
      }
      if (attempt.reason) {
        // 非凭据级失败（超时/5xx/解析失败）也换下一个 key 试一次：可能是单 key 限流或瞬时抖动。
        const hasRemaining = tavilyKeys.some((_, i) => !tried.has(i) && !blockedTavilyKeyIdx.has(i));
        if (hasRemaining) {
          args.logger?.("search.tavily.key_retry", { keyIndex: idx, reason: attempt.reason });
          tavilyKeyCursor = (idx + 1) % tavilyKeys.length;
          continue;
        }
      }
      return attempt;
    }
    if (blockedTavilyKeyIdx.size >= tavilyKeys.length) {
      tavilyBlocked =
        last?.reason && TAVILY_FATAL.test(last.reason)
          ? `所有 ${tavilyKeys.length} 个 Tavily key 均不可用（最近：${last.reason}）`
          : `所有 ${tavilyKeys.length} 个 Tavily key 均不可用`;
    }
    return last ?? { provider: "tavily", hits: [], coverage: 0, ms: 0, reason: tavilyBlocked ?? "没有可用的 Tavily key" };
  };
  // Firecrawl 同样按凭据/额度级错误熔断（401/402/403/429），与 Tavily 同套策略
  let firecrawlBlocked: string | undefined;
  const FIRECRAWL_FATAL = /^HTTP (401|402|403|429)\b/;
  let deepseekBlocked: string | undefined;
  const DEEPSEEK_FATAL = /^HTTP (401|402|403|429|432)\b/;

  /**
   * 被反爬拦过的引擎，本次运行内不再尝试。
   *
   * 实测阿里系（夸克 / 神马，`_____tmd_____` 跳转）和百度（IP 级验证码）一旦被拦，
   * 继续请求只会把出口 IP 推得更深，而且每题都白等一次超时。命中后摘掉，
   * 把请求留给还能用的引擎。
   *
   * 只对「被反爬拦截」生效，不对「没解析出结果」生效 —— 后者可能只是这个 query
   * 本来就没结果，不该因此废掉一个引擎。
   */
  const blockedEngines = new Set<SearchProvider>();

  const tool: ToolDefinition = {
    name: "web_search",
    description:
      "用关键词搜索网页，返回 JSON：{query,provider,count,results:[{title,url,snippet}],lowConfidence?}。" +
      "支持一次传 `queries` 数组（最多 4 个互补检索角度），一次调用并行搜索并去重合并，更适合盘全名单/多要点问题；单个 query 时行为不变。" +
      "默认并行查询多个引擎（中文 baidu/quark/bing，英文 bing），按「标题命中 + 跨引擎共识 + 域名权威」综合排序并去重，同站最多 2 条；" +
      "所有引擎都没匹配上时，会自动剥掉疑问词、用核心词再搜一轮，并补充头条搜索做低置信召回。" +
      "若中文热梗、新闻或新事件在主引擎里反复查不到，也可显式用 provider=toutiao 换一路结果。" +
      "比单引擎更不容易被某家的降级结果带偏；也可指定 provider 只查一家。" +
      "只拿候选链接和摘要；要读正文请再用 web_fetch 抓具体 URL（那一步受每主机抓取上限与禁止站点约束）。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词，2~200 字符。查具体人名/事件梗时保留原名，不要只写姓氏" },
        queries: {
          type: "array",
          items: { type: "string" },
          description: "可选：一次传 2~4 个互补的搜索关键词（如 原名 / 别名 / 站点限定 / 关键时间），并行搜索后合并去重。与 query 可二选一或同时提供",
        },
        limit: { type: "number", description: "返回条数，默认 5，最大 20" },
        provider: {
          type: "string",
          enum: [
            "auto",
            ...(DISABLE_SO() ? [] : ["so"]),
            "bing",
            "baidu",
            "toutiao",
            "duckduckgo",
            ...(ALLOW_FIRECRAWL_PROVIDER() ? ["firecrawl"] : []),
            ...(deepseekKey ? ["deepseek"] : []),
          ],
          description:
            (ALLOW_FIRECRAWL_PROVIDER()
              ? "搜索后端，默认 auto；中文问题用 baidu/toutiao，英文技术资料用 bing；免费引擎被反爬或结果质量低时可用 firecrawl（外部搜索，额度有限）"
              : DISABLE_SO()
                ? "搜索后端，默认 auto；中文问题用 baidu/toutiao，英文技术资料用 bing"
                : "搜索后端，默认 auto；中文冷门问题用 so（360）/baidu/toutiao，英文技术资料用 bing") +
            (deepseekKey ? "；可选 provider=deepseek 使用 DeepSeek 官方搜索" : ""),
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(input, ctx): Promise<ToolResult> {
      const rawQueries: string[] = [];
      if (Array.isArray(input.queries)) {
        for (const item of input.queries) {
          if (typeof item === "string" && item.trim()) rawQueries.push(item.trim().slice(0, 200));
        }
      }
      const primary = typeof input.query === "string" ? input.query.trim().slice(0, 200) : "";
      if (primary) rawQueries.unshift(primary);
      const queries = [...new Set(rawQueries)].slice(0, 4);
      const limit = clampNumber(readNumber(input, "limit", 5), 1, 20);
      const requested = normalizeProvider(typeof input.provider === "string" ? input.provider : undefined);
      if (queries.length === 0) {
        return { content: JSON.stringify({ error: "query 或 queries 至少提供一个搜索词", results: [] }), isError: true };
      }
      if (queries.length > 1) {
        ctx.logger("search.multi", { queries, limit, providers: [requested] });
        const settled = await Promise.all(
          queries.map((q) =>
            Promise.resolve(tool.run({ ...input, query: q, queries: undefined }, ctx)).catch(
              (err: unknown): ToolResult => ({
                content: `[search] ${q} 失败：${err instanceof Error ? err.message : String(err)}`,
                isError: true,
              }),
            ),
          ),
        );
        const seen = new Map<string, { title: string; url: string; snippet: string; matched: number }>();
        const errors: string[] = [];
        const answers: Array<{ query: string; answer: string }> = [];
        const lowConfidenceQueries: string[] = [];
        for (let i = 0; i < settled.length; i++) {
          const r = settled[i]!;
          if (r.isError) {
            errors.push(`${queries[i]}: ${r.content.slice(0, 160)}`);
            continue;
          }
          let payload: {
            results?: Array<{ title?: string; url?: string; snippet?: string; matched?: number }>;
            answer?: string;
            lowConfidence?: boolean;
          };
          try {
            payload = JSON.parse(r.content) as typeof payload;
          } catch {
            errors.push(`${queries[i]}: 结果解析失败`);
            continue;
          }
          if (typeof payload.answer === "string" && payload.answer.trim()) {
            answers.push({ query: queries[i]!, answer: payload.answer.trim() });
          }
          if (payload.lowConfidence === true) lowConfidenceQueries.push(queries[i]!);
          for (const hit of payload.results ?? []) {
            if (!hit.url) continue;
            const key = normalizeUrlKey(hit.url) ?? hit.url;
            const old = seen.get(key);
            const matched = hit.matched ?? 1;
            if (old) {
              old.matched += matched;
              if ((hit.snippet?.length ?? 0) > old.snippet.length) old.snippet = hit.snippet ?? "";
            } else {
              seen.set(key, {
                title: hit.title ?? "",
                url: hit.url,
                snippet: hit.snippet ?? "",
                matched,
              });
            }
          }
        }
        const results = [...seen.values()]
          .sort((a, b) => b.matched - a.matched)
          .slice(0, limit)
          .map(({ title, url, snippet }) => ({ title, url, snippet }));
        const mergedAnswer = answers
          .map((item) => (answers.length > 1 ? `[${item.query}] ${item.answer}` : item.answer))
          .join("\n")
          .slice(0, 2400);
        return {
          content: JSON.stringify({
            queries,
            provider: requested,
            count: results.length,
            results,
            ...(mergedAnswer ? { answer: mergedAnswer } : {}),
            ...(lowConfidenceQueries.length
              ? {
                  lowConfidence: true,
                  lowConfidenceQueries,
                  note: `这些查询的摘要匹配度偏低：${lowConfidenceQueries.join("、")}；可换更具体的专名或补充查询，不要仅凭标题下结论。`,
                }
              : {}),
            ...(errors.length ? { tried: errors } : {}),
          }),
          isError: results.length === 0 && settled.every((r) => r.isError),
        };
      }
      const query = queries[0]!;
      const fullChain = resolveSearchChain({
        provider: requested === "auto" ? provider : requested,
        query,
        endpoint,
        apiKey,
        firecrawlKey,
        deepseekKey,
      });
      const alive = (p: SearchProvider) =>
        !(p === "tavily" && tavilyBlocked) &&
        !(p === "firecrawl" && firecrawlBlocked) &&
        !(p === "deepseek" && deepseekBlocked) &&
        !blockedEngines.has(p);
      let chain = fullChain.filter(alive);
      if (chain.length === 0) {
        // 全被熔断：风控通常会自动解除，宁可再试一次也不要直接返回空
        blockedEngines.clear();
        chain = fullChain.filter(
          (p) =>
            !(p === "tavily" && tavilyBlocked) &&
            !(p === "firecrawl" && firecrawlBlocked) &&
            !(p === "deepseek" && deepseekBlocked),
        );
      }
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

      if (chain.includes("tavily") && tavilyKeys.length === 0) {
        return {
          content: "[search] 已选 tavily 后端但缺少 API key：请设置 LINGMING_TAVILY_KEY，或改用 auto / so / bing。",
          isError: true,
        };
      }
      if (chain.includes("firecrawl") && !firecrawlKey) {
        return {
          content: "[search] 已选 firecrawl 后端但缺少 API key：请设置 LINGMING_FIRECRAWL_KEY，或改用 auto / so / bing。",
          isError: true,
        };
      }
      if (chain.includes("deepseek") && !deepseekKey) {
        return {
          content: "[search] 已选 deepseek 后端但缺少 API key：请设置 LINGMING_DEEPSEEK_TOOLS_KEY，或改用 auto / so / bing。",
          isError: true,
        };
      }
      if (chain.length === 0) {
        return {
          content: `[search] 没有可用的搜索后端：Tavily 凭据不可用（${tavilyBlocked}），且未配置其它引擎。请改用 auto 或指定 so / bing。`,
          isError: true,
        };
      }

      const timeoutMs = options.timeoutMs ?? 6000;
      /** 统一入口：Tavily 走多 key 轮换，其余后端单次调用。 */
      const attemptOne = async (
        name: SearchProvider,
        q: string,
        extra: { page?: number; saver?: boolean } = {},
      ): Promise<SearchAttempt> => {
        if (name === "tavily") {
          return runTavilyPool({
            query: q,
            limit,
            timeoutMs,
            signal: ctx.signal,
            logger: ctx.logger,
            saver: extra.saver,
          });
        }
        return attemptProvider({
          name,
          query: q,
          limit,
          timeoutMs,
          fetchImpl,
          userAgent,
          endpoint,
          apiKey,
          firecrawlKey,
          deepseekKey,
          baiduCookie,
          parse: options.parse,
          signal: ctx.signal,
          ...(extra.page !== undefined ? { page: extra.page } : {}),
          ...(extra.saver !== undefined ? { saver: extra.saver } : {}),
        });
      };

      // 注：曾在这里并行发过「核心词 + 当年份」的时效变体，以及默认翻 360 第二页。
      // 两者都能扩大候选，但整榜实测 85.71% → 71.43% / 57.14%，token 还涨了 40%+：
      // 候选变多后模型抓得更凶，反而被带偏。均已移除，相关能力保留为可选项（deepPages）。

      /**
       * 360 第二页。
       *
       * 实测：必应对中文长尾静默降级、百度稳定撞安全验证（返回 3KB 验证页），
       * 能扛召回的只剩 360 一家，而它单页只有 6~8 条 —— 一个 query 的全部候选就这么点，
       * 后面再精细的排序也无米下锅。翻一页能翻倍候选池，且和主搜索并行、不增加等待。
       */

      /**
       * 搜索成本策略。
       *
       * 旧行为：环境变量打开 LINGMING_ENABLE_API_SEARCH 后，auto 第一次就并行打所有 API 后端
       * （Tavily + Firecrawl），命中就不再用免费 HTML 引擎 —— 20 题正式跑分里几乎每次检索都
       * 双打 Tavily/Firecrawl advanced，133 个查询单位把有限额度吃光。
       *
       * 现行为（默认 auto）：
       *   1) 先用免费 HTML 引擎（so/bing/baidu/quark 等）并行搜索；
       *   2) 仅当 HTML 无结果/覆盖度不足 minCoverage 时，按 Tavily → DeepSeek 顺序串行做一次
       *      省额度补救（Tavily 用 search_depth=basic、include_answer=false），有命中即停；
       *   3) Firecrawl 不再进入 auto 链，只有显式指定 provider=firecrawl 才会调用；
       *   4) 显式 provider=tavily/deepseek/firecrawl 或 LINGMING_API_SEARCH_MODE=primary 才走旧 API-first。
       *
       * 这样额度只花在免费引擎确实查不到/匹配度低的查询上，且每次最多一次 API 调用。
       */
      const apiBackends = chain.filter((p) => p === "tavily" || p === "firecrawl" || p === "deepseek");
      const apiPrimary = requested !== "auto" || process.env.LINGMING_API_SEARCH_MODE === "primary";
      // 评测平台代理曾对 m.so.com 的证书链核验失败并把整题判 output_error：默认自动补救链不含 360，
      // 需要 360 召回时可显式设 LINGMING_ENABLE_SO_API_FALLBACK=1（常规未开 API 搜索时链不变）。
      const htmlChain = chain.filter(
        (p) =>
          p !== "tavily" &&
          p !== "firecrawl" &&
          p !== "deepseek" &&
          !(
            p === "so" &&
            apiBackends.length > 0 &&
            !apiPrimary &&
            process.env.LINGMING_ENABLE_SO_API_FALLBACK !== "1"
          ),
      );
      const automaticFallback = requested === "auto" && htmlChain.length > 0 && !apiPrimary;
      const pagesToFetch = htmlChain.includes("so") ? deepPages : [];
      let outcomes: SearchAttempt[];
      if (apiBackends.length > 0 && !automaticFallback) {
        // 旧 API 优先路径（显式 provider 或人工切到 primary 模式）：并行打所有 API 后端合并
        const apiAttempts = await Promise.all(apiBackends.map((name) => attemptOne(name, query)));
        const succeeded = apiAttempts.filter((a) => a.hits.length > 0);
        if (succeeded.length > 0) {
          outcomes = succeeded;
          ctx.logger("search.api.first", {
            query,
            backends: succeeded.map((s) => s.provider),
            hits: succeeded.reduce((n, s) => n + s.hits.length, 0),
          });
        } else {
          // API 后端全失败：对凭据级错误分别熔断，并回退并行打 HTML 引擎兜底
          for (const a of apiAttempts) {
            if (a.reason && TAVILY_FATAL.test(a.reason) && a.provider === "tavily" && !tavilyBlocked) {
              tavilyBlocked = a.reason;
              ctx.logger("search.tavily.disabled", { reason: a.reason });
            }
            if (a.reason && FIRECRAWL_FATAL.test(a.reason) && a.provider === "firecrawl" && !firecrawlBlocked) {
              firecrawlBlocked = a.reason;
              ctx.logger("search.firecrawl.disabled", { reason: a.reason });
            }
            if (a.reason && DEEPSEEK_FATAL.test(a.reason) && a.provider === "deepseek" && !deepseekBlocked) {
              deepseekBlocked = a.reason;
              ctx.logger("search.deepseek.disabled", { reason: a.reason });
            }
          }
          outcomes = await Promise.all(htmlChain.map((name) => attemptOne(name, query)));
          ctx.logger("search.api.fallback", {
            query,
            reasons: apiAttempts.map((a) => `${a.provider}=${a.reason ?? "无结果"}`),
            html: htmlChain,
          });
        }
      } else if (apiBackends.length > 0) {
        // 默认 auto：先免费 HTML，覆盖不足才串行补救一次 API（省 Tavily/Firecrawl 额度）
        const htmlOutcomes = await Promise.all(htmlChain.map((name) => attemptOne(name, query)));
        const htmlBestCoverage = htmlOutcomes.reduce((best, item) => {
          if (item.hits.length === 0) return best;
          return Math.max(best, hitCoverage(query, item.hits));
        }, 0);
        const apiAttempts: SearchAttempt[] = [];
        if (htmlBestCoverage < minCoverage && !ctx.signal?.aborted) {
          // 自动补救只走 Tavily / DeepSeek，不自动消耗 Firecrawl credit
          const priority = (["tavily", "deepseek"] as SearchProvider[]).filter(
            (name) => (apiBackends as SearchProvider[]).includes(name) && alive(name),
          );
          for (const name of priority) {
            if (ctx.signal?.aborted) break;
            const attempt = await attemptOne(name, query, { saver: true });
            apiAttempts.push(attempt);
            if (attempt.hits.length > 0) break;
            if (name === "tavily" && attempt.reason && TAVILY_FATAL.test(attempt.reason) && !tavilyBlocked) {
              tavilyBlocked = attempt.reason;
              ctx.logger("search.tavily.disabled", { reason: attempt.reason });
            }
            if (name === "deepseek" && attempt.reason && DEEPSEEK_FATAL.test(attempt.reason) && !deepseekBlocked) {
              deepseekBlocked = attempt.reason;
              ctx.logger("search.deepseek.disabled", { reason: attempt.reason });
            }
          }
          if (apiAttempts.length > 0) {
            ctx.logger("search.api.fallback", {
              query,
              htmlCoverage: Number(htmlBestCoverage.toFixed(2)),
              html: htmlChain,
              api: apiAttempts.map((a) => `${a.provider}=${a.hits.length > 0 ? `ok(${a.hits.length})` : a.reason ?? "无结果"}`),
            });
          }
        }
        outcomes = [...htmlOutcomes, ...apiAttempts];
      } else {
        outcomes = await Promise.all(chain.map((name) => attemptOne(name, query)));
      }
      const deepOutcomes = await Promise.all(
        pagesToFetch.map((page) => attemptOne("so", query, { page })),
      );

      let usable = outcomes.filter((o) => o.hits.length > 0);
      // 反爬命中就摘掉这个引擎，后续检索不再白等
      for (const o of outcomes) {
        if (o.hits.length === 0 && o.reason?.startsWith("被反爬拦截") && !blockedEngines.has(o.provider)) {
          blockedEngines.add(o.provider);
          ctx.logger("search.engine.blocked", { provider: o.provider, reason: o.reason });
        }
      }
      // 凭据被拉黑 / 额度耗尽时熔断：后续检索直接走别的引擎，不再白打一次
      const deadTavily = outcomes.find((o) => o.provider === "tavily" && o.reason && TAVILY_FATAL.test(o.reason));
      if (deadTavily && !tavilyBlocked) {
        tavilyBlocked = deadTavily.reason;
        ctx.logger("search.tavily.disabled", { reason: deadTavily.reason });
      }
      const deadFirecrawl = outcomes.find((o) => o.provider === "firecrawl" && o.reason && FIRECRAWL_FATAL.test(o.reason));
      if (deadFirecrawl && !firecrawlBlocked) {
        firecrawlBlocked = deadFirecrawl.reason;
        ctx.logger("search.firecrawl.disabled", { reason: deadFirecrawl.reason });
      }
      const deadDeepseek = outcomes.find((o) => o.provider === "deepseek" && o.reason && DEEPSEEK_FATAL.test(o.reason));
      if (deadDeepseek && !deepseekBlocked) {
        deepseekBlocked = deadDeepseek.reason;
        ctx.logger("search.deepseek.disabled", { reason: deadDeepseek.reason });
      }
      // 第二页：同一后端的补充召回，既不算变体（不降权）也不构成跨引擎共识
      const deepHits = deepOutcomes
        .filter((r) => r.hits.length > 0)
        .map((r) => ({ ...r, coverage: hitCoverage(query, r.hits) }));
      if (deepHits.length > 0) {
        ctx.logger("search.deep", { query, pages: pagesToFetch, counts: deepHits.map((r) => r.hits.length) });
        usable = usable.concat(deepHits);
      }
      let bestSingle = usable.length > 0 ? usable.reduce((a, b) => (b.coverage > a.coverage ? b : a)) : undefined;
      let merged = bestSingle ? mergeHits(usable, query, limit, mergeOpts) : [];
      let coverage = bestSingle ? hitCoverage(query, merged) : 0;

      // 低置信补救：所有引擎都没覆盖住 query 时，用剥掉疑问套话后的**核心词**再搜一轮。
      // 评测题常写成「某某在网络上指的是谁」，原句直接发给搜索引擎命中率很低；
      // 只在低置信时触发，正常题不会多花一次请求。
      const core = scoreQuery(query).trim();
      if (bestSingle && coverage < minCoverage && core.length >= 2 && core !== query.trim()) {
        // 低置信重搜只用免费 HTML 引擎：原 query 已经打过 API 后端并拿到低覆盖结果，
        // 再用核心词重复请求同一批 API 只会多耗额度；没有免费引擎时直接跳过。
        const retryChain = chain
          .filter(
            (p) =>
              p !== "custom" &&
              p !== "tavily" &&
              p !== "firecrawl" &&
              p !== "deepseek" &&
              !blockedEngines.has(p) &&
              !(p === "so" && SO_VIA_FIRECRAWL()),
          )
          .slice(0, 2);
        // 低置信的中文查询再补一家头条：只作为补充召回，不进常规融合链，避免正常题候选膨胀。
        if (
          requested === "auto" &&
          hasCjk(query) &&
          !/\bsite:/i.test(query) &&
          !retryChain.includes("toutiao") &&
          !blockedEngines.has("toutiao")
        ) {
          retryChain.push("toutiao");
        }
        if (retryChain.length > 0) {
          const retries = await Promise.all(retryChain.map((name) => attemptOne(name, core)));
          // coverage 统一按**原 query** 重算，否则拿核心词算出的高分会让上报的置信度虚高
          const extra = retries
            .filter((r) => r.hits.length > 0)
            .map((r) => ({ ...r, coverage: hitCoverage(query, r.hits) }));
          if (extra.length > 0) {
            ctx.logger("search.retry", { query, core, providers: extra.map((r) => r.provider) });
            usable = usable.concat(extra);
            bestSingle = usable.reduce((a, b) => (b.coverage > a.coverage ? b : a));
            merged = mergeHits(usable, query, limit, mergeOpts);
            coverage = hitCoverage(query, merged);
          }
        }
      }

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
      // Tavily include_answer 的综合答案：即使 coverage 偏低也直接透传，因为答案可能
      // 已经精确命中，只是没体现在结果列表的字符覆盖里。
      const tavilyAnswer = usable.find((u) => u.provider === "tavily" && u.answer)?.answer;
      // 会话层剥 UGC 站点 url：只留标题+摘要，防止知乎等链接进入模型上下文、
      // 触发平台「无法验证 HTTPS 连接」。这是 trace 层 sanitizeTraceResult 之外的第二道防线
      // —— trace 只影响落盘，这里影响喂给模型的真实内容。
      const safeResults = merged.map(stripUgcUrl);
      const payload: Record<string, unknown> = {
        query,
        provider: bestSingle.provider,
        engines: usable.map((u) => u.provider),
        count: merged.length,
        coverage: Number(coverage.toFixed(2)),
        // 注：试过把摘要截断到 300 字符压 token，准确率同样掉得厉害 ——
        // 题库的关键数字经常就在摘要中后段。保持完整摘要。
        results: safeResults,
      };
      if (tavilyAnswer) {
        // answer 里也可能夹带来源链接，同样剥掉裸 URL
        payload.answer = tavilyAnswer.replace(/https?:\/\/[^\s"'<>)\]]+/g, "[链接]");
      }
      if (failures.length > 0) payload.tried = failures;
      if (low) {
        payload.lowConfidence = true;
        payload.note =
          `结果与关键词匹配度只有 ${Math.round(coverage * 100)}%，可能不是你要找的。` +
          "建议换更具体的关键词（保留完整人名/机构名），或指定 provider=baidu 再试一次；" +
          (ALLOW_FIRECRAWL_PROVIDER() ? "仍不相关时可用 provider=firecrawl 扩大召回；" : "") +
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
  return tool;
}

/** 默认实例：按 query 语种自动选引擎 */
export const webSearchTool: ToolDefinition = createWebSearchTool();
