/**
 * 本题级网页缓存：web_fetch 写入全文，web_read 按段读取，
 * 相同 URL 再次抓取时直接复用缓存，避免重复出网。
 */

export interface CachedLink {
  text: string;
  url: string;
}

export interface CachedSearchForm {
  action?: string;
  method?: string;
  params: string[];
  placeholder?: string;
}

export interface CachedPage {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string;
  bytes: number;
  text: string;
  totalChars: number;
  rawHtml?: string;
  links: CachedLink[];
  searchForms: CachedSearchForm[];
  statSnippets: string[];
  tables?: string[];
  pagination?: CachedLink[];
  via: string;
  fetchedAt: number;
}

export type CacheLookup =
  | { kind: "page"; page: CachedPage }
  | { kind: "failure"; content: string };

const MAX_ENTRIES = 16;
const MAX_PAGE_CHARS = 200_000;
const MAX_RAW_HTML_CHARS = 250_000;
const MAX_TOTAL_CHARS = 600_000;
/** 失败缓存只保留一小段时间：瞬时 429/5xx 不能把同一题锁死到结束 */
const FAILURE_TTL_MS = 60_000;

/** 去掉 fragment 与常见跟踪参数，得到稳定的缓存 key。 */
export function canonicalCacheKey(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|spm$|from$|source$|ref$|scm$)/i.test(k)) u.searchParams.delete(k);
    }
    return u.toString();
  } catch {
    return raw.trim();
  }
}

export class PageCache {
  private readonly pages = new Map<string, CachedPage>();
  private readonly aliases = new Map<string, string>();
  private readonly failures = new Map<string, { content: string; at: number }>();
  private totalChars = 0;

  lookup(rawUrl: string): CacheLookup | undefined {
    const key = canonicalCacheKey(rawUrl);
    const page = this.findPage(key);
    if (page) return { kind: "page", page };
    const failure = this.failures.get(key);
    if (failure) {
      if (Date.now() - failure.at <= FAILURE_TTL_MS) return { kind: "failure", content: failure.content };
      this.failures.delete(key);
    }
    return undefined;
  }

  set(rawUrl: string, page: CachedPage): void {
    const key = canonicalCacheKey(rawUrl);
    this.removeKey(key);
    this.failures.delete(key);
    const stored: CachedPage = {
      ...page,
      text: page.text.slice(0, MAX_PAGE_CHARS),
      rawHtml: page.rawHtml?.slice(0, MAX_RAW_HTML_CHARS),
    };
    stored.totalChars = stored.text.length;
    this.pages.set(key, stored);
    this.totalChars += stored.text.length;
    const finalKey = canonicalCacheKey(page.finalUrl);
    if (finalKey && finalKey !== key) {
      // 重定向后的最终 URL 也作为别名可直接命中；若之前缓存过旧页面，以本次为准。
      this.removeKey(finalKey);
      this.failures.delete(finalKey);
      this.aliases.set(finalKey, key);
    }
    this.evict();
  }

  setFailure(rawUrl: string, content: string): void {
    const key = canonicalCacheKey(rawUrl);
    if (this.findPage(key)) return;
    this.failures.set(key, { content, at: Date.now() });
    while (this.failures.size > MAX_ENTRIES) {
      const first = this.failures.keys().next().value;
      if (first === undefined) break;
      this.failures.delete(first);
    }
  }

  private findPage(key: string): CachedPage | undefined {
    const direct = this.pages.get(key);
    if (direct) return direct;
    const alias = this.aliases.get(key);
    return alias ? this.pages.get(alias) : undefined;
  }

  private removeKey(key: string): void {
    const primary = this.pages.get(key);
    if (primary) {
      this.totalChars -= primary.text.length;
      this.pages.delete(key);
      for (const [alias, target] of this.aliases) {
        if (target === key) this.aliases.delete(alias);
      }
      return;
    }
    this.aliases.delete(key);
  }

  private evict(): void {
    while (this.pages.size > MAX_ENTRIES || this.totalChars > MAX_TOTAL_CHARS) {
      const first = this.pages.keys().next().value;
      if (first === undefined) break;
      this.removeKey(first);
    }
  }
}