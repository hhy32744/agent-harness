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

/**
 * 按 focus 关键词从长正文里节选最相关的段落窗口。
 *
 * 通用文本处理：不认识具体题目，只做词元命中、数字/标题加权，再把选中的窗口
 * 按原文顺序拼回，适合在长报告/公告里快速定位答案而不必整页灌入上下文。
 */
export function selectFocusExcerpt(
  text: string,
  focus: string,
  maxChars: number,
): { text: string; excerpted: boolean } {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!focus.trim() || maxChars <= 0 || normalized.length <= maxChars) {
    return { text: normalized.slice(0, Math.max(0, maxChars)), excerpted: false };
  }
  const lowerFocus = focus.toLowerCase().trim();
  const rawTerms = lowerFocus
    .split(/[\s,，、;；:：()（）[\]【】"'“”‘’/\\|+]+/)
    .filter((t) => t.length >= 2);
  const terms = new Map<string, number>();
  for (const t of rawTerms) {
    terms.set(t, Math.max(terms.get(t) ?? 0, 3));
    // 中文长词补二元词元，容忍轻微语序/虚词差异
    if (/[\u3400-\u9fff]/.test(t) && t.length >= 4) {
      for (let i = 0; i < t.length - 1; i += 1) {
        const bg = t.slice(i, i + 2);
        if (/^[\u3400-\u9fff]{2}$/.test(bg)) terms.set(bg, Math.max(terms.get(bg) ?? 0, 1));
      }
    }
  }
  if (lowerFocus.length >= 2 && !rawTerms.includes(lowerFocus)) terms.set(lowerFocus, 4);

  // 先按空行切大块；大块继续按行/句号切到 ~450 字符，保留表格行和列表项完整性
  const blocks: string[] = [];
  for (const para of normalized.split(/\n{2,}/)) {
    const p = para.trim();
    if (!p) continue;
    if (p.length <= 520) {
      blocks.push(p);
      continue;
    }
    const parts = p.split(/(?<=[\n。！？!?；;])/);
    let buf = "";
    for (const part of parts) {
      if (buf && buf.length + part.length > 460) {
        blocks.push(buf.trim());
        buf = "";
      }
      buf += part;
    }
    if (buf.trim()) blocks.push(buf.trim());
  }

  const scoreBlock = (block: string): number => {
    const lower = block.toLowerCase();
    let score = 0;
    for (const [term, weight] of terms) {
      if (lower.includes(term)) score += weight;
    }
    if (/\d/.test(block)) score += 0.5;
    if (/^(\s*(?:#{1,6}\s|[-*•]\s|\d+[.)、]\s*))/.test(block)) score += 0.25;
    return score;
  };
  const scored = blocks.map((block, index) => ({ block, index, score: scoreBlock(block) }));
  const candidates = scored
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  if (candidates.length === 0) {
    return { text: normalized.slice(0, maxChars), excerpted: false };
  }

  const marker = `\n…（按检索重点节选，原文共 ${normalized.length} 字符）`;
  const budget = Math.max(120, maxChars - marker.length);
  const picked: typeof scored = [];
  let used = 0;
  // 首段若很短，保留作标题/口径上下文
  if (blocks[0] && blocks[0].length <= 180) {
    picked.push(scored[0]!);
    used += blocks[0].length + 3;
  }
  for (const item of candidates) {
    if (picked.some((p) => p.index === item.index)) continue;
    const cost = item.block.length + 3;
    if (used + cost > budget) continue;
    picked.push(item);
    used += cost;
    if (used >= budget) break;
  }
  if (picked.length === 0) {
    picked.push(candidates[0]!);
  }
  picked.sort((a, b) => a.index - b.index);
  let out = picked.map((p) => p.block).join("\n…\n").slice(0, Math.max(0, budget)).trimEnd();
  out += marker;
  if (out.length > maxChars) out = out.slice(0, maxChars);
  return { text: out, excerpted: true };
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
