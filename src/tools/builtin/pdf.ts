/**
 * PDF 文本提取与长文本检索辅助。
 *
 * 评测里经常需要读财报、公告、论文 PDF；平台环境没有系统 pdftotext，
 * 所以这里用纯 JS 的 unpdf（内含 pdf.js serverless 构建）提取文本层。
 * 只处理可复制文字的 PDF；扫描件仍需要 OCR，提取为空时由调用方给出提示。
 */
import { pathToFileURL } from "node:url";

export interface PdfExtractOptions {
  /** 最多提取多少页，默认 80，避免数百页 PDF 拖慢单题 */
  maxPages?: number;
  /** 返回文本上限（字符），默认 200000，与 PageCache 上限一致 */
  maxChars?: number;
}

export interface PdfExtractResult {
  text: string;
  totalPages: number;
  extractedPages: number;
  truncated: boolean;
}

interface UnpdfModule {
  getDocumentProxy(data: Uint8Array): Promise<{
    numPages: number;
    destroy?: () => Promise<void>;
  }>;
  extractText(
    doc: unknown,
    opts: { pages?: number[]; mergePages?: boolean },
  ): Promise<{ totalPages: number; text: string | string[] }>;
}

let unpdfPromise: Promise<UnpdfModule> | undefined;
const nativeImport = new Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<UnpdfModule>;

function loadUnpdf(): Promise<UnpdfModule> {
  if (!unpdfPromise) {
    // 用 require.resolve + 原生 import()：既绕开 TS CommonJS 对 import() 的改写，
    // 也能在 CommonJS 工程里正确加载 ESM 包。
    const resolved = require.resolve("unpdf");
    unpdfPromise = nativeImport(pathToFileURL(resolved).href);
  }
  return unpdfPromise;
}

/** 判断一段字节流是否是 PDF（允许文件头前面有少量空白/BOM）。 */
export function isPdfBuffer(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 1024);
  for (let i = 0; i <= n - 5; i++) {
    if (
      buf[i] === 0x25 && // %
      buf[i + 1] === 0x50 && // P
      buf[i + 2] === 0x44 && // D
      buf[i + 3] === 0x46 && // F
      buf[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

/** contentType、URL 后缀或文件头任一命中即按 PDF 处理。 */
export function looksLikePdf(
  contentType?: string | null,
  url?: string,
  buf?: Uint8Array,
): boolean {
  if (buf && isPdfBuffer(buf)) return true;
  if (/application\/(?:x-)?pdf/i.test(contentType ?? "")) return true;
  if (!buf && url && /\.pdf(?:[?#]|$)/i.test(url)) return true;
  return false;
}

/**
 * 提取 PDF 文本层；按页加标记，方便模型按页核对和引用。
 * 提取失败会抛错，由调用方转成 JSON 提示，不让整题崩溃。
 */
export async function extractPdfText(
  data: Uint8Array,
  opts: PdfExtractOptions = {},
): Promise<PdfExtractResult> {
  if (!isPdfBuffer(data)) {
    throw new Error("不是有效的 PDF 文件（缺少 %PDF- 文件头）");
  }
  const unpdf = await loadUnpdf();
  // pdf.js 可能会 transfer/detach 输入 buffer，复制一份避免影响调用方。
  const bytes = Uint8Array.from(data);
  const doc = await unpdf.getDocumentProxy(bytes);
  try {
    const totalPages = doc.numPages;
    const maxPages = Math.max(1, Math.floor(opts.maxPages ?? 80));
    const extractedPages = Math.min(totalPages, maxPages);
    const pages = Array.from({ length: extractedPages }, (_, i) => i + 1);
    const out = await unpdf.extractText(doc, { pages, mergePages: false });
    const chunks = Array.isArray(out.text) ? out.text : [out.text];
    let text = chunks
      .map((chunk, idx) => {
        const body = String(chunk ?? "").trim();
        return body ? `【第 ${idx + 1} 页】\n${body}` : "";
      })
      .filter(Boolean)
      .join("\n\n");
    const maxChars = Math.max(1000, Math.floor(opts.maxChars ?? 200_000));
    const chunkTruncated = text.length > maxChars;
    if (chunkTruncated) text = text.slice(0, maxChars);
    return {
      text,
      totalPages,
      extractedPages,
      truncated: chunkTruncated || extractedPages < totalPages,
    };
  } finally {
    try {
      await doc.destroy?.();
    } catch {
      /* 释放失败不影响结果 */
    }
  }
}

export interface QueryContextResult {
  /** 命中行数 */
  hits: number;
  /** 全文总行数 */
  totalLines: number;
  /** 带行号与上下文的摘录 */
  output: string;
  /** 是否因输出上限被截断 */
  truncated: boolean;
}

function queryTokens(query: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]+)"|'([^']+)'|[^\s]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    const raw = (m[1] ?? m[2] ?? m[0]).trim().toLowerCase();
    if (raw) tokens.push(raw);
  }
  return tokens;
}

/**
 * 在长文本/PDF 提取文本中按关键词定位命中行，返回带行号的上下文窗口。
 * 多个关键词用空格分隔，命中任一即算命中；支持用英文双引号包住完整短语。
 */
export function grepTextContext(
  text: string,
  query: string,
  opts: { contextLines?: number; maxChars?: number; maxHits?: number } = {},
): QueryContextResult {
  const lines = text.split(/\r?\n/);
  const tokens = queryTokens(query);
  if (!tokens.length) {
    return { hits: 0, totalLines: lines.length, output: "", truncated: false };
  }
  const matchIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const low = lines[i]!.toLowerCase();
    if (tokens.some((t) => low.includes(t))) matchIdx.push(i);
  }
  const context = Math.max(0, Math.floor(opts.contextLines ?? 2));
  const maxHits = Math.max(1, Math.floor(opts.maxHits ?? 20));
  const maxChars = Math.max(500, Math.floor(opts.maxChars ?? 12_000));
  const ranges: Array<[number, number]> = [];
  for (const idx of matchIdx.slice(0, maxHits)) {
    const start = Math.max(0, idx - context);
    const end = Math.min(lines.length - 1, idx + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      ranges.push([start, end]);
    }
  }
  const blocks: string[] = [];
  let used = 0;
  let truncated = matchIdx.length > maxHits;
  for (const [start, end] of ranges) {
    const blockLines: string[] = [];
    for (let i = start; i <= end; i++) {
      const row = `${i + 1}: ${lines[i]!}`;
      if (used + row.length + 1 > maxChars) {
        truncated = true;
        break;
      }
      blockLines.push(row);
      used += row.length + 1;
    }
    if (blockLines.length) blocks.push(blockLines.join("\n"));
    if (truncated && used >= maxChars) break;
  }
  return {
    hits: matchIdx.length,
    totalLines: lines.length,
    output: blocks.join("\n...\n"),
    truncated,
  };
}
