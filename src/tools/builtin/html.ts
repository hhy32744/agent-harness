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
