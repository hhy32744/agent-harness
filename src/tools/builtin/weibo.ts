/**
 * 微博站内搜索（免登录访客态）：访客 Cookie + /ajax/statuses/search。
 *
 * 为什么需要：微博正文页对爬虫是登录墙，但访客态 ajax 搜索接口能返回帖子摘要、
 * 作者 uid 与配图直链（sinaimg）；榜单长图题的「答案」就在配图里，拿到直链后
 * 直接 read_image 读图即可。不返回 weibo.com 链接（见 tools.ts 的 UGC 黑名单）。
 */
import type { ToolDefinition } from "../types";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

type FetchLike = typeof fetch;

function limitSignal(sig: AbortSignal | undefined, ms: number): AbortSignal | undefined {
  try {
    const t = AbortSignal.timeout(ms);
    return sig && typeof AbortSignal.any === "function" ? AbortSignal.any([sig, t]) : sig ?? t;
  } catch {
    return sig;
  }
}

class CookieJar {
  private m = new Map<string, string>();
  addFrom(resp: Response): void {
    const anyHeaders = resp.headers as Headers & { getSetCookie?: () => string[] };
    const list =
      typeof anyHeaders.getSetCookie === "function"
        ? anyHeaders.getSetCookie()
        : (resp.headers.get("set-cookie") ?? "").split(/,(?=\s*[A-Za-z0-9_\-]+=)/);
    for (const sc of list) {
      const kv = (sc || "").split(";")[0]!.trim();
      const i = kv.indexOf("=");
      if (i > 0) this.m.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    }
  }
  header(): string {
    return [...this.m.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

async function wbFetch(
  doFetch: FetchLike,
  jar: CookieJar,
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "user-agent": UA,
    "accept-language": "zh-CN,zh;q=0.9",
    ...(opts.headers ?? {}),
  };
  const ck = jar.header();
  if (ck) headers.cookie = ck;
  const r = await doFetch(url, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body,
    // 手动处理 302 的 set-cookie
    redirect: "manual",
    signal: opts.signal,
  });
  jar.addFrom(r);
  return r;
}

/** 拿访客 Cookie（SUB/SUBP）+ XSRF-TOKEN；失败不抛，后续请求会自然拿不到数据 */
async function bootstrapVisitor(doFetch: FetchLike, jar: CookieJar, uid: string, signal?: AbortSignal): Promise<void> {
  try {
    const fp = { os: "1", browser: "Chrome131,0,0,0", fonts: "undefined", screenInfo: "1920*1080*24", plugins: "" };
    const body = new URLSearchParams({ cb: "gen_callback", fp: JSON.stringify(fp) }).toString();
    const r1 = await wbFetch(doFetch, jar, "https://passport.weibo.com/visitor/genvisitor", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", referer: "https://passport.weibo.com/visitor/visitor" },
      body,
      signal,
    });
    const t1 = await r1.text();
    const tid = t1.match(/"tid":"([^"]+)"/)?.[1];
    if (!tid) return;
    const params = new URLSearchParams({
      a: "incarnate",
      t: tid,
      w: "2",
      c: "095",
      gc: "",
      cb: "cross_domain",
      from: "weibo",
      _rand: String(Math.random()),
    });
    const r2 = await wbFetch(doFetch, jar, "https://passport.weibo.com/visitor/visitor?" + params.toString(), { signal });
    await r2.text();
    const r3 = await wbFetch(doFetch, jar, "https://weibo.com/" + (uid ? "u/" + encodeURIComponent(uid) : ""), { signal });
    await r3.text();
  } catch {
    // 访客态初始化失败时继续尝试请求，由调用方按空结果处理
  }
}

function stripTags(s: string): string {
  return s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

const MONTHS: Record<string, string> = {
  Jan: "01",
  Feb: "02",
  Mar: "03",
  Apr: "04",
  May: "05",
  Jun: "06",
  Jul: "07",
  Aug: "08",
  Sep: "09",
  Oct: "10",
  Nov: "11",
  Dec: "12",
};

/** "Tue Dec 01 17:30:00 +0800 2026" → "2026-12-01 17:30" */
function parseCreated(raw: string): string {
  const m = raw.match(/[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}:\d{2}):\d{2}\s+[+-]\d{4}\s+(\d{4})/);
  if (!m) return "";
  const mm = MONTHS[m[1]!];
  if (!mm) return "";
  return `${m[4]}-${mm}-${m[2]!.padStart(2, "0")} ${m[3]}`;
}

function imagesOf(st: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (u: unknown) => {
    if (typeof u === "string" && u.startsWith("http") && !out.includes(u)) out.push(u);
  };
  const infos = st.pic_infos as Record<string, { largest?: { url?: string }; large?: { url?: string }; bmiddle?: { url?: string } }> | undefined;
  if (infos && typeof infos === "object") {
    for (const v of Object.values(infos)) {
      const u = v?.largest?.url ?? v?.large?.url ?? v?.bmiddle?.url;
      add(u);
    }
  }
  const pics = st.pics as Array<{ large?: { url?: string }; url?: string }> | undefined;
  if (Array.isArray(pics)) for (const p of pics) add(p?.large?.url ?? p?.url);
  return out;
}

/** 新浪新闻的微博镜像时间线（sina.cn/media/<uid>）：weibo 站内搜索索引滞后时兜底 */
async function sinaMediaPosts(
  doFetch: FetchLike,
  uid: string,
  month: string,
  signal?: AbortSignal,
  queryTerms: readonly string[] = [],
): Promise<Array<{ date: string; user: string; uid: string; text: string; images: string[]; reposts: number; comments: number; likes: number }>> {
  const clean = (s: string) =>
    s
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/[ \t]+/g, " ")
      .replace(/\s*\n\s*/g, "\n")
      .trim();
  const out: Array<{ date: string; user: string; uid: string; text: string; images: string[]; reposts: number; comments: number; likes: number }> = [];
  try {
    const r = await doFetch(`https://www.sina.cn/media/${encodeURIComponent(uid)}`, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
      signal,
    });
    if (!r.ok) return out;
    const html = await r.text();
    const re = /class="post-link"[^>]*href="\/news\/detail\/(\d{15,20})\.html"([\s\S]*?)<\/article>/g;
    let x: RegExpExecArray | null;
    const picks: Array<{ mid: string; date: string; text: string }> = [];
    while ((x = re.exec(html)) !== null && picks.length < 40) {
      const block = x[2]!;
      const tm = block.match(/class="time">([^<]+)/)?.[1]?.trim() ?? "";
      const date = tm.replace(/\//g, "-").slice(0, 16);
      if (month && !date.startsWith(month)) continue;
      const tx = block.match(/class="post-text">([\s\S]*?)<\/div>/)?.[1] ?? "";
      picks.push({ mid: x[1]!, date, text: clean(tx).slice(0, 240) });
    }
    picks.sort((a, b) => b.date.localeCompare(a.date));
    const matched = queryTerms.length ? picks.filter((p) => queryTerms.some((t) => p.text.includes(t))) : [];
    const chosen = (matched.length ? matched : picks).slice(0, 12);
    for (const p of chosen) {
      const images: string[] = [];
      try {
        const rd = await doFetch(`https://www.sina.cn/news/detail/${p.mid}.html`, {
          headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
          signal,
        });
        if (rd.ok) {
          const dh = await rd.text();
          for (const im of dh.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
            let src = im[1]!.trim();
            if (src.startsWith("//")) src = "https:" + src;
            if (!/sinaimg\.cn\//.test(src)) continue;
            if (!/\/(?:middle|thumbnail|large|mw\d+|orj\d+|small)\//.test(src)) continue;
            if (/tva\d*\.|crop\./i.test(src)) continue;
            const big = src
              .replace(/^http:\/\//, "https://")
              .replace(/\/(?:middle|thumbnail|small|orj\d+)\//, "/large/")
              .replace(/\/mw\d+\//, "/large/");
            if (images.length < 4 && !images.includes(big)) images.push(big);
          }
        }
      } catch {
        // 单条详情页失败不影响其它帖子
      }
      out.push({ date: p.date, user: "", uid, text: p.text, images, reposts: 0, comments: 0, likes: 0 });
    }
  } catch {
    // ignore
  }
  return out;
}

export const weiboSearchTool: ToolDefinition = {
  name: "weibo_search",
  timeoutMs: 30_000,
  description:
    "微博站内搜索（免登录访客态）：按关键词搜微博，返回 JSON：{count,posts:[{date,user,uid,text,images,reposts,comments,likes}]}。" +
    "images 是配图直链（sinaimg），可直接交给 read_image 读图（榜单/长图题的答案）。" +
    "可传 uid 限定某个博主；不知道 uid 时先只传 query 全局搜一次，从结果里的 uid 拿到博主 id 再带 uid 搜该博主的其他帖子；" +
    "可传 month（YYYY-MM）只看某月的帖子。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索关键词，如「互动榜」「9月 榜单」" },
      uid: { type: "string", description: "可选：限定某个博主（纯数字 uid）" },
      month: { type: "string", description: "可选：按月份过滤，格式 YYYY-MM" },
      limit: { type: "number", description: "最多返回多少条，默认 8，最大 20" },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async run(input, ctx) {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    const uid = typeof input.uid === "string" ? input.uid.trim() : typeof input.uid === "number" ? String(input.uid) : "";
    const month = typeof input.month === "string" ? input.month.trim() : "";
    const limit = Math.max(1, Math.min(20, Math.floor(Number(input.limit) || 8)));
    if (!query) return { content: JSON.stringify({ count: 0, hint: "query 不能为空" }), isError: true };

    const doFetch = (ctx.fetch ?? fetch) as FetchLike;
    const jar = new CookieJar();
    try {
      await bootstrapVisitor(doFetch, jar, uid, limitSignal(ctx.signal, 15_000));
    } catch {
      // ignore
    }
    const params = new URLSearchParams({ q: query, page: "1", ...(uid ? { uid } : {}) });
    let raw = "";
    try {
      const resp = await wbFetch(doFetch, jar, "https://weibo.com/ajax/statuses/search?" + params.toString(), {
        headers: {
          accept: "application/json, text/plain, */*",
          referer: "https://weibo.com/u/" + (uid || "1"),
          "x-requested-with": "XMLHttpRequest",
          origin: "https://weibo.com",
        },
        signal: limitSignal(ctx.signal, 12_000),
      });
      raw = await resp.text().catch(() => "");
    } catch {
      // 站内搜索不可达时不直接失败：带 uid 时继续走新浪新闻镜像兜底
    }
    const asAny = (): { statuses?: Array<Record<string, unknown>> } | null => {
      try {
        return JSON.parse(raw) as { statuses?: Array<Record<string, unknown>> };
      } catch {
        return null;
      }
    };
    const data = asAny();
    const statuses: Array<Record<string, unknown>> = data && Array.isArray(data.statuses) ? data.statuses : [];
    const posts: Array<{ date: string; user: string; uid: string; text: string; images: string[]; reposts: number; comments: number; likes: number }> = [];
    for (const st of statuses) {
      if (posts.length >= 60) break;
      const s = st as Record<string, unknown>;
      const u = (s.user ?? {}) as Record<string, unknown>;
      const date = parseCreated(String(s.created_at ?? ""));
      if (month && !date.startsWith(month)) continue;
      posts.push({
        date,
        user: String(u.screen_name ?? ""),
        uid: String(u.id ?? u.idstr ?? ""),
        text: stripTags(String(s.text_raw ?? s.text ?? "")).slice(0, 240),
        images: imagesOf(s).slice(0, 4),
        reposts: Number(s.reposts_count ?? 0),
        comments: Number(s.comments_count ?? 0),
        likes: Number(s.attitudes_count ?? 0),
      });
    }
    let out = posts.slice(0, limit);
    let via = "weibo-search";
    // 微博站内搜索索引对新帖有延迟：带 uid 且没搜到时，用新浪新闻镜像时间线兜底
    if (out.length === 0 && uid) {
      const terms = query
        .split(/[\s,，、]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && !/^\d{4}$/.test(t));
      const mirror = await sinaMediaPosts(doFetch, uid, month, limitSignal(ctx.signal, 20_000), terms);
      if (mirror.length) {
        out = mirror.slice(0, limit);
        via = "sina-mirror";
      }
    }
    return {
      content: JSON.stringify({
        count: out.length,
        via,
        hint: out.length
          ? "如仍未找到目标月份，可去掉 month 看看列表里有什么月份，或换更短关键词。"
          : "未搜到匹配微博：可换更短关键词（如博主简称 + 榜单），或改用 web_search 找新浪新闻镜像页（sina.cn/media/<uid>）。",
        posts: out,
      }),
    };
  },
};