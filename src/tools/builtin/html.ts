/**
 * HTML → 可读正文。
 *
 * 为什么单独抽一个模块：评测平台里 token 是按"每次请求的上下文"累加的，
 * 回填一整页 20 万字节的 HTML 等于一次塞进 5 万 token，十轮下来就是几十万 ——
 * 这是实测里最大的浪费源。抓网页的正确姿势是先把导航/脚本/样式剥掉，
 * 只把正文交给模型。
 *
 * 不做完整解析（那要引第三方库），只处理对"读网页"真正有影响的三件事：
 * 丢掉 script/style/注释、块级标签断行、解实体。
 */
import { decodeEntities } from "./params";

/** 取 <title>，顺手解实体、压空白 */
export function extractTitle(html: string): string {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (!m) return "";
  return decodeEntities(m[1]!)
    .replace(/\s+/g, " ")
    .trim();
}

/** 按 Content-Type / meta charset 解码响应字节，兼容 GBK/GB2312 中文站点。 */
export function decodeHtmlBytes(buf: Buffer, contentType = ""): string {
  let charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (!charset) {
    const head = buf.subarray(0, 4096).toString("latin1");
    charset =
      /<meta\b[^>]*charset\s*=\s*["']?\s*([\w-]+)/i.exec(head)?.[1] ??
      /<meta\b[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head)?.[1];
  }
  const label = (charset ?? "utf-8").trim().toLowerCase();
  const normalized = /^(gbk|gb2312|gb_2312-80|x-gbk|gb18030)$/i.test(label) ? "gb18030" : label;
  try {
    return new TextDecoder(normalized).decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

function cellText(cell: string): string {
  return decodeEntities(cell.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .replace(/\|/g, "\\|")
    .trim()
    .slice(0, 200);
}

/**
 * 从 HTML 里抽取小规模数据表格并转成 Markdown。
 * 只返回至少 2 行 2 列的表，避免把布局表格/单格矩阵当数据表塞给模型。
 */
export function extractHtmlTables(html: string, maxTables = 3, maxRows = 60): string[] {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const out: string[] = [];
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table\s*>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tableRe.exec(cleaned)) !== null && out.length < maxTables) {
    const rows: string[][] = [];
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(tm[1] ?? "")) !== null && rows.length <= maxRows) {
      const cells: string[] = [];
      const cellRe = /<(td|th)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1] ?? "")) !== null) cells.push(cellText(cm[2] ?? ""));
      if (cells.length >= 2 && cells.some((c) => c.length > 0)) rows.push(cells);
    }
    if (rows.length < 2) continue;
    const cols = Math.min(12, Math.max(...rows.map((r) => r.length)));
    if (cols < 2) continue;
    const picked = rows.slice(0, maxRows).map((r) => Array.from({ length: cols }, (_, i) => r[i] ?? ""));
    const lines = [
      `| ${picked[0]!.join(" | ")} |`,
      `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`,
      ...picked.slice(1).map((r) => `| ${r.join(" | ")} |`),
    ];
    const md = lines.join("\n");
    if (md.length >= 20) out.push(md.slice(0, 8000));
  }
  return out;
}

/** 抽取通用分页链接（rel=next / 下一页 / 数字页码），帮助列表页翻页。 */
export function extractPaginationLinks(
  html: string,
  baseUrl: string,
  limit = 8,
): { text: string; url: string }[] {
  const out: { text: string; url: string }[] = [];
  const seen = new Set<string>();
  const add = (label: string, href: string) => {
    if (!href || /^(?:javascript:|#|mailto:)/i.test(href)) return;
    try {
      const u = new URL(decodeEntities(href), baseUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") return;
      u.hash = "";
      if (u.href === baseUrl) return;
      if (seen.has(u.href) || out.length >= limit) return;
      seen.add(u.href);
      out.push({ text: label.trim().slice(0, 40) || "分页", url: u.href });
    } catch {
      // ignore malformed href
    }
  };
  const head = html.slice(0, 200_000);
  for (const m of head.matchAll(/<link\b[^>]*rel=["'][^"']*\bnext\b[^"']*["'][^>]*>/gi)) {
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(m[0])?.[1];
    if (href) add("next", href);
  }
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let am: RegExpExecArray | null;
  while ((am = anchorRe.exec(head)) !== null && out.length < limit) {
    const attrs = am[1] ?? "";
    const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const rawHref = href?.[1] ?? href?.[2] ?? href?.[3] ?? "";
    if (!rawHref) continue;
    const relNext = /\brel\s*=\s*["'][^"']*\bnext\b/i.test(attrs);
    const label = decodeEntities((am[2] ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    const key = label.toLowerCase();
    const isPager =
      relNext ||
      /^(下一页|下页|下一頁|后一页|後一頁|上一页|上页|上一頁|尾页|末页|first|last|next(\s*page)?|prev(ious)?(\s*page)?|»|›|>|>>|«|‹|<|<<)$/i.test(key) ||
      /^(?:第?\s*\d{1,4}\s*页|page\s*\d{1,4}|p\.?\s*\d{1,4}|\d{1,4})$/i.test(key);
    if (isPager) add(label || (relNext ? "next" : "分页"), rawHref);
  }
  return out;
}

export function htmlToText(html: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");

  const blocked = cleaned
    .replace(
      /<\/(p|div|section|article|aside|li|tr|h[1-6]|blockquote|pre|table|ul|ol|dl|dt|dd|header|footer|nav|figure)\s*>/gi,
      "\n",
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(td|th)\s*>/gi, "\t")
    .replace(/<[^>]+>/g, " ");

  return decodeEntities(blocked)
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
