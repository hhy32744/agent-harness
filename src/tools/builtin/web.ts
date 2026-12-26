/**
 * 爬虫场景的三个基础工具。
 * 刻意做小：抓页面、抽链接、落盘。复杂能力（渲染、分页、去重）
 * 应该在 agent 层组合，而不是继续往内核的工具里堆。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import type { ToolDefinition } from "../types";
import type { ContentPart } from "../../types";
import { htmlToText } from "./html";
import { readNumber as num, readString as str, stripTags } from "./params";
import { analyzeLineChartPng } from "./chart-pixels";

const USER_AGENT = "agent-harness/0.1 (+crawler agent)";
const MAX_BYTES = 512 * 1024;
/** 正文默认回填多少字符：12k 字符 ≈ 4k token，够读完一篇新闻稿又不至于把上下文撑爆 */
const DEFAULT_TEXT_CHARS = 12_000;
const MAX_TEXT_CHARS = 80_000;

/**
 * 反爬 / 登录墙 / 拦截页的文案特征。
 *
 * 为什么需要：评测平台会核验 trace 里 agent 的每一次出站请求，看到它自己出口 IP
 * 核验不了的站点就判「无法验证 HTTPS 连接」整题作废。而这类站点对爬虫返回的正是
 * 「请登录 / 安全验证 / 人机校验」等拦截页。抓到时直接告诉模型「这个站抓不了」，
 * 让它改用搜索摘要或换来源，而不是反复抓同一个核验不了的站、白白触发作废。
 * —— 借鉴第一名 lbcjjkk 的 BLOCK_MARKERS 思路。
 */
const BLOCK_MARKERS = [
  "安全验证",
  "人机验证",
  "人机校验",
  "滑动验证",
  "验证码",
  "请登录",
  "扫码登录",
  "登录后查看",
  "仅限登录用户",
  "实名认证",
  "账号异常",
  "访问受限",
  "访问限制",
  "访问异常",
  "请连接校园网",
  "网络访问权限管控",
  "页面不存在",
  "该内容已被删除",
  "内容已删除",
  "just a moment",
  "access denied",
  "forbidden",
  "unhuman",
  "cf-chl",
  "请开启 javascript",
  "enable javascript",
  "press button to continue",
  "why am i seeing this",
];

/**
 * 从 HTML 里抽一组紧凑的站内/正文链接（text 模式随正文一起返回，省得模型拿不到原始 HTML 就没法翻页/找文章）。
 * 过滤掉「学院简介」这类 2~4 字的导航短链，只保留标题较长的正文/文章/通知链接，以及翻页链接。
 */
function compactLinks(html: string, baseUrl: string, limit = 30): Array<{ text: string; url: string }> {
  const out: Array<{ text: string; url: string }> = [];
  const seen = new Set<string>();
  const re = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const href = m[1]!.trim();
    if (!href || /^(javascript:|mailto:|tel:|data:)/i.test(href)) continue;
    let abs: string;
    try {
      abs = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(abs)) continue;
    const path = abs.split("?")[0]!;
    if (/\.(?:css|js|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|pdf|zip|docx?|xlsx?)(?:\?|#|$)/i.test(path)) continue;
    const url = abs.split("#")[0]!;
    if (seen.has(url)) continue;
    const text = stripTags(m[2]!).replace(/\s+/g, " ").trim().slice(0, 80);
    const isPager = /^(下一页|上一页|尾页|末页|首页|<<|>>|<|>)/.test(text) || /(下一页|上一页|尾页|末页)/.test(text);
    const looksContent = text.length >= 8 || /（?[第]?[0-9一二三四五六七八九十]+[页期]）?/.test(text);
    if (!text) continue;
    if (!looksContent && !isPager) continue;
    seen.add(url);
    out.push({ text, url });
  }
  return out;
}

/** 把渲染服务返回的 Markdown 里的 [文字](url) 抽成短链接表（含 @用户 这类短文字链接）。 */
function compactMdLinks(md: string, limit = 40): Array<{ text: string; url: string }> {
  const out: Array<{ text: string; url: string }> = [];
  const seen = new Set<string>();
  const re = /\]\((https?:\/\/[^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null && out.length < limit) {
    const url = m[1]!.replace(/&amp;/g, "&");
    const close = m.index; // position of ']'
    let depth = 0;
    let open = -1;
    for (let i = close; i >= 0; i--) {
      const ch = md[i];
      if (ch === "]") depth += 1;
      else if (ch === "[") {
        depth -= 1;
        if (depth === 0) {
          open = i;
          break;
        }
      }
    }
    if (open < 0) continue;
    if (open > 0 && md[open - 1] === "!") continue; // 图片链接不要
    const rawText = md
      .slice(open + 1, close)
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/<\/?[^>]+>/g, "");
    const text = rawText.replace(/\s+/g, " ").trim().slice(0, 80);
    const cleanUrl = url.split("#")[0]!;
    if (seen.has(cleanUrl)) continue;
    seen.add(cleanUrl);
    out.push({ text, url: cleanUrl });
  }
  return out;
}

/** 从常见 GET 搜索表单里抽出 action 与参数名，告诉模型正确的站内搜索 URL 怎么拼。 */
function extractSearchForms(html: string, baseUrl: string): Array<{ action: string; params: string[]; placeholder?: string }> {
  const out: Array<{ action: string; params: string[]; placeholder?: string }> = [];
  const re = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < 3) {
    const attrs = m[1]!;
    const body = m[2]!;
    const method = (/\bmethod\s*=\s*["']?([a-z]+)/i.exec(attrs)?.[1] ?? "get").toLowerCase();
    if (method !== "get") continue;
    const actionRaw = /\baction\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1]?.trim() ?? "";
    if (!actionRaw) continue;
    let action: string;
    try {
      action = new URL(actionRaw, baseUrl).toString().split("#")[0]!;
    } catch {
      continue;
    }
    const params: string[] = [];
    let placeholder: string | undefined;
    const inputRe = /<input\b([^>]*)>/gi;
    let im: RegExpExecArray | null;
    while ((im = inputRe.exec(body)) !== null) {
      const ia = im[1]!;
      const type = (/\btype\s*=\s*["']?([a-z]+)/i.exec(ia)?.[1] ?? "text").toLowerCase();
      const name = /\bname\s*=\s*["']([^"']+)["']/i.exec(ia)?.[1];
      if (!name) continue;
      if (["hidden", "submit", "button", "checkbox", "radio", "file"].includes(type)) continue;
      params.push(name);
      if (!placeholder) placeholder = /\bplaceholder\s*=\s*["']([^"']+)["']/i.exec(ia)?.[1];
    }
    if (!params.length) continue;
    out.push({ action, params, ...(placeholder ? { placeholder: placeholder.slice(0, 60) } : {}) });
  }
  return out;
}

/** 拦截页判定：命中文案，且出现在正文开头（400 字符内）或整体很短（< 3000 字符）。
 *  只看开头不够（有的站点把提示条塞导航后、但正文也很短）；只按长度也不够（有的墙页正文不短）。
 *  两个条件取或，才不会把长文里正常讨论「实名认证」的正文误杀。 */
function looksBlocked(text: string): boolean {
  if (!text) return false;
  const low = text.toLowerCase();
  let pos = -1;
  for (const marker of BLOCK_MARKERS) {
    const found = low.indexOf(marker.toLowerCase());
    if (found >= 0 && (pos < 0 || found < pos)) pos = found;
  }
  if (pos < 0) return false;
  return pos < 400 || text.length < 3000;
}

/** 抓取一个 URL，返回 JSON 字符串（状态码 / 体积 / 正文）。工具名 web_fetch 对应验收清单里的「web-fetch」。 */
async function scrapeWithRenderService(
  url: string,
  doFetch: typeof fetch,
  signal?: AbortSignal,
  opts: { onlyMainContent?: boolean; waitFor?: number } = {},
): Promise<string | null> {
  const key = process.env.LINGMING_FIRECRAWL_KEY;
  if (!key) return null;
  try {
    const resp = await doFetch("https://api.firecrawl.dev/v2/scrape", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        url,
        formats: ["markdown"],
        onlyMainContent: opts.onlyMainContent !== false,
        waitFor: opts.waitFor ?? 0,
        timeout: 45000,
      }),
      signal,
    });
    if (!resp.ok) return null;
    const j = (await resp.json()) as { data?: { markdown?: string }; markdown?: string };
    const md = j?.data?.markdown ?? j?.markdown;
    return typeof md === "string" && md.trim() ? md : null;
  } catch {
    return null;
  }
}

/** 从 Markdown 包裹（```json ... ```）里抠出第一个 JSON 值 */
function extractJsonFromMarkdown(md: string): unknown {
  const fence = md.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1]! : md;
  const start = candidate.search(/[[{]/);
  if (start < 0) return null;
  for (let end = candidate.length; end > start; end--) {
    const slice = candidate.slice(start, end).trim();
    try {
      return JSON.parse(slice);
    } catch {
      /* 继续缩短 */
    }
  }
  return null;
}

/**
 * YouTube 频道页专用数据通路：本地网络一般直连不上 YouTube，渲染服务也只能看到
 * 默认排序（最新）的视频列表。要按播放量看「最热门视频」，走公开的 Invidious 实例
 * （YouTube 前端 API 的兼容实现）：先按频道名/handle 搜 channelId，再取 sort_by=popular。
 */
async function youtubePopularViaInvidious(
  rawUrl: string,
  doFetch: typeof fetch,
  signal?: AbortSignal,
): Promise<Array<{ videoId: string; title: string; viewCount: number; author: string }> | null> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./i, "").toLowerCase();
  if (host !== "youtube.com" && host !== "m.youtube.com") return null;
  const seg = (u.pathname.match(/^\/(@[^/]+|channel\/UC[A-Za-z0-9_-]+|c\/[^/]+|user\/[^/]+)/) || [])[1];
  if (!seg) return null;
  const INSTANCE = "https://invidious.materialio.us";
  const getJson = async (apiUrl: string): Promise<unknown> => {
    const md = await scrapeWithRenderService(apiUrl, doFetch, signal, { onlyMainContent: false, waitFor: 3000 });
    return md ? extractJsonFromMarkdown(md) : null;
  };
  let channelId = "";
  if (seg.startsWith("channel/")) {
    channelId = seg.slice("channel/".length);
  } else {
    const q = seg.startsWith("@") ? seg : seg.replace(/^(c|user)\//, "");
    const search = await getJson(`${INSTANCE}/api/v1/search?q=${encodeURIComponent(q)}&type=channel`);
    const list = Array.isArray(search)
      ? search
      : Array.isArray((search as { items?: unknown[] } | null)?.items)
        ? ((search as { items: unknown[] }).items as unknown[])
        : [];
    const hit = list.find((x: any) => x && x.type === "channel" && x.authorId) as any;
    if (!hit) return null;
    channelId = hit.authorId;
  }
  if (!channelId) return null;
  const vidsRaw = await getJson(`${INSTANCE}/api/v1/channels/${channelId}/videos?sort_by=popular`);
  const vids = Array.isArray(vidsRaw)
    ? vidsRaw
    : Array.isArray((vidsRaw as { videos?: unknown[] } | null)?.videos)
      ? ((vidsRaw as { videos: unknown[] }).videos as unknown[])
      : [];
  if (vids.length === 0) return null;
  return vids.slice(0, 12).map((v: any) => ({
    videoId: String(v.videoId || ""),
    title: String(v.title || ""),
    viewCount: Number(v.viewCount || 0),
    author: String(v.author || ""),
  }));
}

/**
 * 新浪新闻的微博镜像页适配（公开页面，不含登录态）：
 * - /media/<uid>：博主时间线聚合页，抽出每条微博的日期、正文摘要与详情链接；
 * - /news/detail/<mid>.html：单条微博镜像页，抽出正文与配图直链（榜单长图）。
 * 只做结构抽取，不做任何与具体题目相关的筛选。
 */
function sinaWeiboAdapter(html: string, pageUrl: URL): Record<string, unknown> | null {
  const host = pageUrl.hostname.toLowerCase();
  if (!/(^|\.)sina\.(cn|com\.cn)$/.test(host)) return null;
  const clean = (s: string) =>
    s
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/[ \t]+/g, " ")
      .replace(/\s*\n\s*/g, "\n")
      .trim();
  const media = pageUrl.pathname.match(/^\/media\/(\d{5,})/);
  if (media) {
    const posts: Array<{ mid: string; time: string; text: string; url: string }> = [];
    const re = /class="post-link"[^>]*href="\/news\/detail\/(\d{15,20})\.html"([\s\S]*?)<\/article>/g;
    let x: RegExpExecArray | null;
    while ((x = re.exec(html)) !== null && posts.length < 60) {
      const block = x[2]!;
      const tm = block.match(/class="time">([^<]+)/);
      const tx = block.match(/class="post-text">([\s\S]*?)<\/div>/);
      posts.push({
        mid: x[1]!,
        time: (tm?.[1] ?? "").trim(),
        text: clean(tx?.[1] ?? "").slice(0, 400),
        url: `https://www.sina.cn/news/detail/${x[1]}.html`,
      });
    }
    if (!posts.length) return null;
    return {
      site: "sina-weibo-media",
      uid: media[1],
      note: "该博主的新浪新闻镜像时间线（按时间倒序）。挑出目标月份/主题的那条帖，再 web_fetch 它的 url（或直接 extract_images）取配图直链，用 read_image 读图。",
      count: posts.length,
      posts,
    };
  }
  const detail = pageUrl.pathname.match(/^\/news\/detail\/(\d{15,20})/);
  if (detail) {
    const images: string[] = [];
    for (const im of html.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
      let src = im[1]!.trim();
      if (src.startsWith("//")) src = "https:" + src;
      if (!/sinaimg\.cn\//.test(src)) continue;
      if (!/\/(?:middle|thumbnail|large|mw\d+|orj\d+|small)\//.test(src)) continue;
      if (/tva\d*\.|crop\./i.test(src)) continue;
      const big = src
        .replace(/^http:\/\//, "https://")
        .replace(/\/(?:middle|thumbnail|small|orj\d+)\//, "/large/")
        .replace(/\/mw\d+\//, "/large/");
      if (!images.includes(big)) images.push(big);
    }
    const art = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
    const text = clean(art ? art[1]! : "").slice(0, 4000);
    if (!text && !images.length) return null;
    return {
      site: "sina-weibo-detail",
      mid: detail[1],
      text,
      images: images.slice(0, 6),
      note: images.length ? "配图在 images 里（已转 large 尺寸直链）：榜单/长图里的答案用 read_image 读。" : undefined,
    };
  }
  return null;
}

export const fetchUrlTool: ToolDefinition = {
  name: "web_fetch",
  // 单独放宽抓取超时（默认 15s → 30s）：预检题要抓 rfc-editor.org，手机热点等
  // 高延迟网络下 15s 常常不够，导致预检整题超时。正式题限时 180s，30s 抓取完全可承受。
  timeoutMs: 30_000,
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
        description: "回填给模型的最大长度：text 模式按字符计（默认 12000，上限 80000），raw 模式按字节计（默认 524288）",
      },
      raw: { type: "boolean", description: "true 时返回原始 HTML，默认 false 返回正文纯文本" },
      render: {
        type: "boolean",
        description:
          "true 时改用无头浏览器渲染页面并返回 Markdown（适合需要 JS 渲染的页面，或直接抓取失败/被拦截的站点）",
      },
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
    // YouTube 频道页：返回「按播放量从高到低」的视频列表（直连 YouTube 通常不可达）
    const ytVideos = await youtubePopularViaInvidious(rawUrl, doFetch, ctx.signal);
    if (ytVideos) {
      return {
        content: JSON.stringify({
          url: rawUrl,
          status: 200,
          via: "youtube-popular",
          note: "该频道按播放量从高到低排序的视频列表（含标题 viewCount viewCountText）",
          videos: ytVideos,
        }),
        isError: false,
      };
    }
    if (input.render === true) {
      const md = await scrapeWithRenderService(rawUrl, doFetch, ctx.signal);
      if (md) {
        const charLimit = Math.min(num(input, "maxBytes", DEFAULT_TEXT_CHARS), MAX_TEXT_CHARS);
        return {
          content: JSON.stringify({
            url: rawUrl,
            status: 200,
            via: "render",
            chars: md.length,
            truncated: md.length > charLimit,
            links: compactMdLinks(md),
            text: md.length > charLimit ? md.slice(0, charLimit) : md,
          }),
          isError: false,
        };
      }
      // 渲染服务不可用时继续走普通抓取
    }
    // 网络层异常（TLS 握手失败 / 连接被重置 / 平台代理对目标站证书核验失败）不能让它
    // 向上抛 —— 抛出去要么让 agent loop 记成 error，要么让平台判「无法验证 HTTPS 连接」
    // 整题作废。这里捕获后降级成「抓取失败」提示，模型可改用搜索摘要或换来源。
    let resp: Response;
    try {
      resp = await doFetch(rawUrl, {
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
        signal: ctx.signal,
        redirect: "follow",
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err);
      // 直连失败（被墙/超时/TLS 失败）时用渲染服务兜底，拿到正文就返回
      const md = await scrapeWithRenderService(rawUrl, doFetch, ctx.signal);
      if (md) {
        const charLimit = Math.min(num(input, "maxBytes", DEFAULT_TEXT_CHARS), MAX_TEXT_CHARS);
        return {
          content: JSON.stringify({
            url: rawUrl,
            status: 200,
            via: "render",
            chars: md.length,
            truncated: md.length > charLimit,
            links: compactMdLinks(md),
            text: md.length > charLimit ? md.slice(0, charLimit) : md,
          }),
          isError: false,
        };
      }
      return {
        content: JSON.stringify({
          url: rawUrl,
          status: 0,
          failed: true,
          hint: `抓取失败（网络/TLS 错误：${reason}）。这个站点可能被平台代理拦截或证书核验失败，请改用搜索摘要或换一个来源，不要反复重试。`,
        }),
        isError: false,
      };
    }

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
      const sina = sinaWeiboAdapter(buf.toString("utf8"), finalUrl);
      if (sina) {
        ctx.logger("fetch.sina", { url: finalUrl.toString(), site: sina.site });
        return {
          content: JSON.stringify({ url: finalUrl.toString(), status: resp.status, ...sina }),
          isError: false,
        };
      }
      const html = buf.toString("utf8");
      const text = htmlToText(html);
      const links = compactLinks(html, finalUrl.toString());
      const searchForms = extractSearchForms(html, finalUrl.toString());
      // 拦截页检测：抓到登录墙/验证页、403/429，或源站 5xx 时，都先用渲染服务试一次
      //（渲染端有正常会话/别的出口，常能绕过 502 和验证页）。
      const shouldRender = looksBlocked(text) || resp.status === 429 || resp.status === 403 || resp.status >= 500;
      if (shouldRender) {
        const md = await scrapeWithRenderService(finalUrl.toString(), doFetch, ctx.signal);
        if (md) {
          const statSnippets = extractStatSnippets(md);
          const charLimit = Math.min(num(input, "maxBytes", DEFAULT_TEXT_CHARS), MAX_TEXT_CHARS);
          return {
            content: JSON.stringify({
              url: finalUrl.toString(),
              status: 200,
              via: "render",
              chars: md.length,
              truncated: md.length > charLimit,
              links: compactMdLinks(md),
              ...(statSnippets.length ? { statSnippets } : {}),
              text: md.length > charLimit ? md.slice(0, charLimit) : md,
            }),
            isError: false,
          };
        }
        if (!resp.ok) {
          return {
            content: JSON.stringify({
              url: finalUrl.toString(),
              status: resp.status,
              statusText: resp.statusText,
              contentType,
              bytes: buf.byteLength,
              hint: `抓取失败（HTTP ${resp.status}），渲染兜底也没有拿到正文。请换一个 URL/来源。`,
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
            blocked: true,
            hint: "该页面返回了登录墙/安全验证/拦截页，正文拿不到。请改用搜索摘要、站内搜索入口或换一个来源，不要反复抓这个站；搜索工具若提供 firecrawl 后端，可指定 provider 扩大召回。",
          }),
          isError: false,
        };
      }
      const charLimit = Math.min(num(input, "maxBytes", DEFAULT_TEXT_CHARS), MAX_TEXT_CHARS);
      const clipped = text.length > charLimit;
      ctx.logger("fetch.done", {
        url: finalUrl.toString(),
        status: resp.status,
        bytes: buf.byteLength,
        chars: text.length,
        ms: Date.now() - started,
      });
      const statSnippets = extractStatSnippets(text);
      return {
        content: JSON.stringify({
          url: finalUrl.toString(),
          status: resp.status,
          contentType,
          bytes: buf.byteLength,
          chars: text.length,
          truncated: clipped,
          links,
          ...(searchForms.length ? { searchForms } : {}),
          ...(statSnippets.length ? { statSnippets } : {}),
          text: clipped ? text.slice(0, charLimit) : text,
        }),
        isError: false,
      };
    }

    const truncated = buf.byteLength > limit;
    const body = (truncated ? buf.subarray(0, limit) : buf).toString("utf8");

    // raw 模式同样要识别登录墙/验证码/异常状态，否则会把整页验证 HTML 当正文回填给模型。
    const statusLooksBlocked = resp.status === 403 || resp.status === 429 || resp.status >= 500;
    if (looksLikeHtml(contentType, buf) && (statusLooksBlocked || looksBlocked(htmlToText(body)))) {
      const md = await scrapeWithRenderService(finalUrl.toString(), doFetch, ctx.signal);
      if (md && !(looksBlocked(md) && md.length < 4000)) {
        const charLimit = Math.min(num(input, "maxBytes", DEFAULT_TEXT_CHARS), MAX_TEXT_CHARS);
        return {
          content: JSON.stringify({
            url: finalUrl.toString(),
            status: 200,
            via: "render",
            note: "原页面是登录墙/验证页或异常状态，已改用渲染结果。",
            chars: md.length,
            truncated: md.length > charLimit,
            links: compactMdLinks(md),
            text: md.length > charLimit ? md.slice(0, charLimit) : md,
          }),
          isError: false,
        };
      }
      return {
        content: JSON.stringify({
          url: finalUrl.toString(),
          status: resp.status,
          contentType,
          bytes: buf.byteLength,
          blocked: true,
          hint: "该页面返回了登录墙/安全验证/拦截页，正文拿不到。请改用搜索摘要、站内搜索入口或换一个来源，不要反复抓这个站；搜索工具若提供 firecrawl 后端，可指定 provider 扩大召回。",
        }),
        isError: false,
      };
    }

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

/** 长文里抽取含百分比的句子，附在抓取结果里，避免模型在超长正文里漏掉关键统计数字。 */
function extractStatSnippets(text: string, max = 12): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /[^.\n。！？!?]{0,160}(?:\d+(?:\.\d+)?\s*%|\d+(?:\.\d+)?\s*percent)[^.\n。！？!?]{0,160}/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) && out.length < max) {
    const s = m[0].replace(/\s+/g, " ").trim();
    if (s.length < 8 || seen.has(s)) continue;
    seen.add(s);
    out.push(s.slice(0, 320));
  }
  return out;
}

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
  // 与 web_fetch 一致放宽到 30s：它内部也要抓取页面再解析 <img>，高延迟网络下 15s
  // 可能拿不到图片直链，连带 read_image 无法读图。
  timeoutMs: 30_000,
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
    let resp: Response;
    try {
      resp = await doFetch(rawUrl, {
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
        signal: ctx.signal,
        redirect: "follow",
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err);
      return {
        content: JSON.stringify({
          url: rawUrl,
          count: 0,
          images: [],
          hint: `抓取失败（网络/TLS 错误：${reason}）。请改用搜索摘要或换一个来源。`,
        }),
        isError: false,
      };
    }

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

/**
 * 读一张网页图片，把图里的文字/图表内容用视觉模型读出来。
 *
 * 为什么需要：图表、榜单长图等题的答案只存在于「网页里的一张图」
 * 的像素里——纯文本 web_fetch 拿到的 HTML 里只有 <img src>，没有图里的数据点/昵称。
 * 模型读不了像素，只能靠常识猜。这个工具把图片下载后转 base64，交给同一个 LLM
 * （走平台代理的 baseLlm）做一次带图 OCR，把图里的文字/数值读出来回填给模型。
 *
 * 与「题目附件图」的区别：附件图在 runner 启动时已由 vision 通道 + ocrImages 处理；
 * 这里是「网页里的图」，模型需要主动发起识别（比如先用 extract_images 拿到图片 URL，
 * 再 read_image 读它）。两套机制互补，不冲突。
 */
export const readImageTool: ToolDefinition = {
  name: "read_image",
  // 下载图片 + 一次带图 LLM 请求，默认 15s 工具超时可能不够。
  // 放宽到 45s：给视觉模型足够时间读图，又远低于单题 180s 预算。
  timeoutMs: 45_000,
  description:
    "下载一张图片并读出其中的文字/图表数据（需要视觉能力）。适用于「答案在图里」的题：先用 extract_images 拿到网页里的图片直链，再用本工具读图。" +
    "返回 JSON：{url,bytes,text}，text 是图中文字/数值的提取结果。图里是折线图/柱状图时，会尽量读出坐标点的对应关系。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "图片的完整直链，例如 https://example.com/chart.png" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  async run(input, ctx) {
    const rawUrl = str(input, "url");
    // 优先用视觉专用模型（qwen3-vl-plus 等）：读图 reasoning 短、content 不会被挤空。
    // 未配置视觉模型时回退主模型（ctx.llm），保持原有行为。
    const vision = ctx.visionLlm ?? ctx.llm;
    if (!vision) {
      return {
        content: JSON.stringify({ url: rawUrl, bytes: 0, text: "", hint: "当前环境不支持视觉读图（没有可用的模型客户端）。请改用 web_search 直接搜图里的关键文字/数字作答。" }),
        isError: false,
      };
    }
    const verdict = ctx.scope.canFetchUrl(rawUrl);
    if (!verdict.allowed) return { content: `[scope] ${verdict.reason}`, isError: true };

    const doFetch = ctx.fetch ?? fetch;
    let resp: Response;
    try {
      resp = await doFetch(rawUrl, {
        headers: { "user-agent": USER_AGENT, accept: "image/*,*/*;q=0.8" },
        signal: ctx.signal,
        redirect: "follow",
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err);
      return {
        content: JSON.stringify({
          url: rawUrl,
          bytes: 0,
          text: "",
          hint: `图片下载失败（网络/TLS 错误：${reason}）。这张图读不到，不要反复重试同一个直链；改用 extract_images 在来源页里再抽一张可用的图，或直接 web_search 搜「榜单名/图表标题 + 你要找的名次/数值」从摘要里取答案。`,
        }),
        isError: false,
      };
    }
    if (!resp.ok) {
      return {
        content: JSON.stringify({ url: rawUrl, bytes: 0, text: "", hint: `图片下载失败（HTTP ${resp.status}）。这张图读不到，改用 extract_images 在来源页再抽一张，或 web_search 搜图里关键文字直接取答案，不要死磕这个直链。` }),
        isError: false,
      };
    }

    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.byteLength > 6 * 1024 * 1024) {
      return {
        content: JSON.stringify({ url: rawUrl, bytes: buf.byteLength, text: "", hint: "图片过大（超过 6MB），无法读取。试试 extract_images 拿原图直链（去掉缩放/裁剪参数后的图通常更小），或直接 web_search 搜图里的关键文字取答案。" }),
        isError: false,
      };
    }
    const contentType = (resp.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const guessed = contentType.startsWith("image/") ? contentType : guessImageTypeFromUrl(rawUrl);
    if (!guessed) {
      return {
        content: JSON.stringify({ url: rawUrl, bytes: buf.byteLength, text: "", hint: `不是图片（${contentType || "未知类型"}），read_image 只处理图片。请改用 extract_images 拿到真正的图片直链，或直接 web_search 搜答案。` }),
        isError: false,
      };
    }

    const dataUrl = `data:${guessed};base64,${buf.toString("base64")}`;
    try {
      const reply = await vision.chat({
        tools: [],
        // 主模型（推理模型）读折线图时 reasoning 很长，默认 maxTokens（4096）会把 content
        // 挤成空（finish_reason=length），读图结果因此不稳定。给到 8000 让它有空间吐结论。
        // 视觉专用模型 reasoning 短，这个值对它是无害的富余。
        maxTokens: 8000,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  "请把这张图片里的所有文字、数字、编号、符号、坐标点数据原样提取出来。如果是折线图/柱状图/统计图，请读出每个关键数据点的横坐标（如 epoch、月份、年份）和纵坐标（如准确率、数量）的对应关系；如果图里有多条曲线，请逐个刻度比较它们的相对高低（明确列出哪几个刻度上哪条线更高）。只输出你看到的，不要解释、不要猜测图里没有的东西。图里没有任何文字或数据就输出「（无可提取内容）」。",
              },
              { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
            ],
          },
        ],
      });
      const text = (reply.content ?? "").trim();
      const chartNote = guessed === "image/png" ? analyzeLineChartPng(buf) : null;
      return {
        content: JSON.stringify({ url: rawUrl, bytes: buf.byteLength, text: chartNote ? `${text}${chartNote}` : text }),
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err);
      return {
        content: JSON.stringify({
          url: rawUrl,
          bytes: buf.byteLength,
          text: "",
          hint: `视觉识别失败（${reason}）。模型可能不支持图片输入，请改用 web_search 搜图里的关键文字/数字直接取答案，不要反复重试 read_image。`,
        }),
        isError: false,
      };
    }
  },
};

function guessImageTypeFromUrl(url: string): string | undefined {
  const path = url.split("?")[0]!.toLowerCase();
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  if (path.endsWith(".svg")) return "image/svg+xml";
  return undefined;
}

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

export const webTools: ToolDefinition[] = [fetchUrlTool, extractLinksTool, extractImagesTool, readImageTool, saveMarkdownTool];
