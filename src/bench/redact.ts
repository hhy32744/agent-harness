/**
 * 脱敏：评测平台对"跑分材料"有硬要求——临时凭据和带签名的附件链接
 * 不能出现在日志与轨迹里。这件事如果散落在各个写日志的地方，
 * 迟早会漏一处，所以统一收成一个小模块，所有对外文本都过它。
 *
 * 处理顺序有讲究：
 *   1) 附件链接 -> [附件 N]（最具体，先换掉，避免后面被 URL 规则改得面目全非）
 *   2) 其余 URL 的敏感查询串 -> 只留 origin + path
 *   3) 凭据原文 -> [REDACTED]
 */

export interface Attachment {
  /** 从 1 开始，与提示词里出现的顺序一致 */
  index: number;
  url: string;
  /** image = Markdown 图片语法，file = 普通链接 */
  kind: "image" | "file";
  /** 方括号里的文字，例如「附件 1」 */
  label: string;
}

const IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
const LINK_RE = /\[([^\]]*)\]\(([^)\s]+)\)/g;
/** 查询串里出现这些键就当"带签名"，整条查询串丢掉 */
const SIGNED_KEYS = /(^|[?&])(signature|sig|token|expires|x-amz-|x-goog-|access[_-]?key|auth|key|apikey|api_key|secret|password)=/i;
const URL_RE = /https?:\/\/[^\s"'<>)\]，。；：、]+/g;
/**
 * 通用凭据模式：即便调用方没有把某个 key 放进 secrets，也不能让它在轨迹/日志里裸奔。
 * 只匹配足够长的 token，避免误伤普通英文单词（例如 "demo"、"task"）。
 */
const SECRET_PATTERNS: Array<{ re: RegExp; to: string }> = [
  { re: /\bBearer\s+[^\s,;")]+/gi, to: "Bearer [REDACTED]" },
  { re: /\btvly-[A-Za-z0-9_-]{8,}\b/g, to: "[REDACTED]" },
  { re: /\bfc-[A-Za-z0-9_-]{12,}\b/g, to: "[REDACTED]" },
  { re: /\bsk-[A-Za-z0-9_-]{8,}\b/g, to: "[REDACTED]" },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, to: "[REDACTED]" },
  { re: /\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g, to: "[REDACTED]" },
  {
    re: /(\b(?:api[_-]?key|apikey|secret|password|passwd|access[_-]?token)\s*[=:]\s*["']?)[A-Za-z0-9._-]{6,}/gi,
    to: "$1[REDACTED]",
  },
];

/** 用通用凭据模式抹一遍文本（memory 落盘等不走完整 Redactor 的场景也可复用） */
export function redactSecretsInText(input: string): string {
  let s = input;
  for (const { re, to } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    s = s.replace(re, to);
  }
  return s;
}

/**
 * 从环境变量里收集所有长得像凭据的值（API key / token / cookie），供 Redactor 兜底替换。
 * 只读值、不写日志；值太短或明显是开关/数字的跳过。
 */
export function collectSecretsFromEnv(env: Record<string, string | undefined>): string[] {
  const out: Set<string> = new Set();
  for (const [name, raw] of Object.entries(env)) {
    if (!raw) continue;
    if (!/(?:^|_)(?:API_?KEYS?|KEYS?|TOKENS?|SECRETS?|PASSWORDS?|COOKIES?)(?:_\d+)?$/i.test(name)) continue;
    for (const part of raw.split(/[\s,;]+/)) {
      const v = part.trim();
      if (v.length < 6) continue;
      if (/^(?:true|false|enabled|disabled|yes|no)$/i.test(v)) continue;
      out.add(v);
    }
  }
  return [...out];
}

/**
 * 从提示词里按出现顺序抽出附件。
 * 图片单独扫一遍、普通链接再扫一遍，两者按位置排序后统一编号；
 * 同一个 URL 只编号一次（题目偶尔会把同一附件写两遍）。
 */
export function extractAttachments(prompt: string): Attachment[] {
  const found: Array<{ at: number; url: string; kind: "image" | "file"; label: string }> = [];

  for (const m of prompt.matchAll(IMAGE_RE)) {
    found.push({ at: m.index ?? 0, url: m[2]!, kind: "image", label: m[1] || "附件" });
  }
  for (const m of prompt.matchAll(LINK_RE)) {
    // 图片语法 `![x](y)` 里的 `[x](y)` 也会被这个正则命中，跳过与图片重叠的那些
    const at = m.index ?? 0;
    const isImage = prompt.slice(Math.max(0, at - 1), at) === "!";
    if (isImage) continue;
    found.push({ at, url: m[2]!, kind: "file", label: m[1] || "附件" });
  }

  found.sort((a, b) => a.at - b.at);
  const seen = new Map<string, Attachment>();
  const out: Attachment[] = [];
  for (const item of found) {
    if (seen.has(item.url)) continue;
    const attachment: Attachment = { index: out.length + 1, url: item.url, kind: item.kind, label: item.label };
    seen.set(item.url, attachment);
    out.push(attachment);
  }
  return out;
}

function safeDecode(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

/** 一条 URL 是否"带签名"（有 token / signature / 过期时间之类的查询串） */
export function isSignedUrl(raw: string): boolean {
  const q = raw.indexOf("?");
  if (q === -1) return false;
  return SIGNED_KEYS.test(raw.slice(q));
}

/** 去掉签名查询串，保留 origin + path；解析失败就原样返回 */
export function stripSignedQuery(raw: string): string {
  if (!isSignedUrl(raw)) return raw;
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    const q = raw.indexOf("?");
    return q === -1 ? raw : raw.slice(0, q);
  }
}

export interface RedactorOptions {
  /** 需要抹掉的凭据原文（通常是 --key） */
  secrets?: string[];
  attachments?: Attachment[];
  /** 额外需要抹掉的字符串（例如题目环境里的其他 token） */
  extraSecrets?: string[];
}

export class Redactor {
  private readonly secrets: string[];
  private readonly attachments: Attachment[];

  constructor(options: RedactorOptions = {}) {
    const raw = [...(options.secrets ?? []), ...(options.extraSecrets ?? [])]
      .map((s) => s.trim())
      .filter(Boolean);
    // 去重并按长度降序：先替换长的，避免短串把长串切碎
    this.secrets = [...new Set(raw)].sort((a, b) => b.length - a.length);
    this.attachments = [...(options.attachments ?? [])].sort((a, b) => b.url.length - a.url.length);
  }

  /** 任意文本 -> 可对外公开的文本 */
  text(input: string): string {
    if (!input) return input;
    let s = input;

    // 1) 附件：整段 markdown 语法（含图片的 !）替换成编号，
    //    否则会留下 `![附件 1]([附件 1])` 这种半截东西
    s = s.replace(/!?\[[^\]]*\]\(([^)\s]+)\)/g, (whole, url: string) => {
      const hit = this.findAttachment(url);
      return hit ? `[附件 ${hit.index}]` : whole;
    });

    // 2) 裸链接形式（不在 markdown 语法里）再兜一次
    for (const a of this.attachments) {
      s = s.split(a.url).join(`[附件 ${a.index}]`);
      // 有些题目会把 URL 做一层百分号编码，再兜一次
      const encoded = encodeURI(a.url);
      if (encoded !== a.url) s = s.split(encoded).join(`[附件 ${a.index}]`);
    }

    // 3) 其余 URL：带签名的只留 origin + path
    s = s.replace(URL_RE, (u) => stripSignedQuery(u));

    // 4) 凭据原文 + 通用凭据模式
    // Bearer 后面跟着的任何 token 都当凭据处理，不管长短 —— 短 key 也不能漏
    s = redactSecretsInText(s);
    for (const secret of this.secrets) {
      // 太短的串做全局替换会误伤正常文字（比如 4 个字符的测试 key），
      // 这种只替换 Bearer 形式，上面那条正则已经覆盖。
      if (secret.length < 6) continue;
      s = s.split(secret).join("[REDACTED]");
    }
    return s;
  }

  private findAttachment(url: string): Attachment | undefined {
    const exact = this.attachments.find((a) => a.url === url);
    if (exact) return exact;
    const decoded = safeDecode(url);
    return this.attachments.find((a) => safeDecode(a.url) === decoded);
  }

  /** 对象里的所有字符串字段都过一遍，键名保持原样 */
  value<T>(input: T): T {
    if (typeof input === "string") return this.text(input) as unknown as T;
    if (Array.isArray(input)) return input.map((v) => this.value(v)) as unknown as T;
    if (input && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) out[k] = this.value(v);
      return out as T;
    }
    return input;
  }
}
