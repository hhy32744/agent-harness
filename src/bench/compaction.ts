/**
 * 评测模式的上下文压缩（只生成送给模型的视图，不改写 session 原始轨迹）。
 *
 * 策略（保守，优先保留最近事实）：
 * 1. system / user 消息原样保留（题目与规则不能动）；
 * 2. 最近 N 条工具结果完整保留；
 * 3. 更早且超过 NO_COMPRESS_BELOW 的工具结果保留开头，并按预算摘出表格行/日期行；
 * 4. 超长 assistant 文本截断，但 toolCalls 原样保留，保证消息序列合法。
 */
import type { Message } from "../types";

export const NO_COMPRESS_BELOW = 3000;
export const KEY_LINE_BUDGET = 4000;
export const OLDER_TOOL_CHARS = 400;
export const ASSISTANT_CHARS = 1200;
export const KEEP_RECENT_TOOL_RESULTS = 3;

const TABLE_LINE = /^\|/;
const DATE_LINE =
  /\b(?:19|20)\d{2}\b|\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/i;

export interface CompactionOptions {
  keepRecentToolResults?: number;
  olderToolChars?: number;
  assistantChars?: number;
}

function pickKeyLines(body: string, budget: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (!TABLE_LINE.test(line) && !DATE_LINE.test(line)) continue;
    if (used + line.length > budget) break;
    out.push(line);
    used += line.length + 1;
  }
  return out;
}

export function compactMessages(messages: readonly Message[], options: CompactionOptions = {}): Message[] {
  const keepRecent = Math.max(0, options.keepRecentToolResults ?? KEEP_RECENT_TOOL_RESULTS);
  const olderToolChars = Math.max(60, options.olderToolChars ?? OLDER_TOOL_CHARS);
  const assistantChars = Math.max(200, options.assistantChars ?? ASSISTANT_CHARS);

  const toolIndexes = messages
    .map((message, index) => (message.role === "tool" ? index : -1))
    .filter((index) => index >= 0);
  const keepFrom = toolIndexes.length > keepRecent ? toolIndexes[toolIndexes.length - keepRecent]! : 0;

  return messages.map((message, index) => {
    if (message.role === "system" || message.role === "user") return message;

    const content = message.content ?? "";
    if (message.role === "tool" && index < keepFrom && content.length > NO_COMPRESS_BELOW) {
      const cutAt = content.lastIndexOf("\n", olderToolChars);
      const head = content.slice(0, cutAt > 0 ? cutAt : olderToolChars);
      const keyLines = pickKeyLines(content.slice(head.length), KEY_LINE_BUDGET);
      const keptChars = keyLines.reduce((sum, line) => sum + line.length + 1, 0);
      const omitted = Math.max(0, content.length - head.length - keptChars);
      const tail = keyLines.length
        ? `\n\n…（中间省略约 ${omitted} 字）…\n[以下关键行已从原文原样摘出，可直接引用]\n${keyLines.join("\n")}\n`
        : "";
      return {
        ...message,
        content:
          `${head}${tail}` +
          `（注意：这是裁剪版，原文共 ${content.length} 字，比你看到的更长；` +
          `不要因为某一行不在上面就断定原文没有它，需要完整内容时可用 web_read 读取缓存全文。）`,
      };
    }

    if (message.role === "assistant" && content.length > assistantChars) {
      return {
        ...message,
        content: `${content.slice(0, assistantChars)}…（中间推理过长，已截断）`,
      };
    }
    return message;
  });
}