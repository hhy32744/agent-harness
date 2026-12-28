/**
 * 提交前的通用答案后处理与校验（纯函数，便于离线测试）。
 *
 * 这里只做与具体题目无关的规则：
 * 1. 识别占位式答复，避免把「任务超时/未能给出答复」当最终答案；
 * 2. 识别题目显式要求的输出格式（Markdown 表格 / JSON / 列表）并校验草稿；
 * 3. 抽取工具证据，找出草稿中没有出处的长数字与年龄数字。
 *
 * 不包含任何按具体题目、城市、机构写死的补全规则。
 */
import type { Message } from "../types";

/** 仅凭内容判断是否为占位/失败式答复 */
export function isPlaceholderAnswer(raw: string): boolean {
  const text = raw.trim();
  if (!text) return true;
  if (text.length > 160) return false;
  return /^(?:（?\s*)?(?:任务超时|任务执行失败|未能在限定轮次内|未能完成(?:任务|作答)|无法确定[。.!！]?$|无法回答[。.!！]?$|没有找到(?:相关)?(?:信息|答案)[。.!！]?$|未找到(?:相关)?(?:信息|答案)[。.!！]?$|I\s+(?:cannot|can't)\s+(?:determine|answer)|Unable\s+to\s+(?:determine|answer))/i.test(
    text,
  );
}

/** 把会话里用户题面与非错误工具结果拼成证据池；不包含 assistant 自己的推测 */
export function extractEvidence(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const content = message.content;
      parts.push(typeof content === "string" ? content : JSON.stringify(content));
      continue;
    }
    if (message.role === "tool" && !message.isError) {
      parts.push(message.content);
    }
  }
  return parts.join("\n");
}

/**
 * 找出答案里没有在证据中出现的长数字（去千分位后 ≥4 位）以及「N 岁」数字。
 * 只用于触发一次带证据的修正请求，不直接判分。
 */
export function findUnsupportedNumbers(answer: string, evidence: string, limit = 5): string[] {
  const text = answer.replace(/https?:\/\/\S+/g, " ");
  const normalize = (value: string): string => value.replace(/[,\s]/g, "");

  const longNumbers = Array.from(text.matchAll(/\d[\d,]*(?:\.\d+)?/g))
    .map((match) => normalize(match[0]))
    .filter((value) => value.length >= 4);
  const ages = Array.from(text.matchAll(/(\d+(?:\.\d+)?)\s*(?:岁|周岁)/g)).map((match) =>
    normalize(match[1] ?? ""),
  );

  const pool = normalize(evidence);
  const missing: string[] = [];
  for (const value of [...longNumbers, ...ages]) {
    if (!value || missing.includes(value)) continue;
    if (pool.includes(value)) continue;
    missing.push(value);
    if (missing.length >= limit) break;
  }
  return missing;
}

export interface FormatRequirements {
  table: boolean;
  json: boolean;
  list: boolean;
}

/** 从题面识别显式输出格式要求（宁缺毋滥，避免把普通问句误判为格式题） */
export function detectFormatRequirements(question: string): FormatRequirements {
  const q = question.replace(/\s+/g, " ");
  const table =
    /(?:以|用|按|整理成|制作|生成|画|输出|返回|给出|采用).{0,12}(?:表格|table)|(?:表格|table).{0,8}(?:形式|格式|输出|呈现|列出)|(?:markdown|md)\s*(?:表格|table)|列名|表头|\bcolumns?\b/i.test(
      q,
    );
  const json = /\bjson\b|json\s*(?:格式|对象|数组|输出)/i.test(q);
  const list =
    /(?:以|用|按|输出|返回|给出|采用).{0,10}(?:列表|清单|要点|项目符号|bullet)|(?:列表|清单|要点)\s*(?:形式|格式|输出|呈现)|编号列表|分点(?:列出|作答|回答)|逐条(?:列出|作答|回答)|bullet\s*(?:list|points?)/i.test(
      q,
    );
  return { table, json, list };
}

function hasMarkdownTable(answer: string): boolean {
  const lines = answer.split(/\r?\n/).map((line) => line.trim());
  const separator = lines.findIndex((line) => /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(line));
  if (separator < 0) return false;
  const before = lines.slice(0, separator).filter((line) => line.includes("|") && !/^[-:|\s]+$/.test(line));
  const after = lines.slice(separator + 1).filter((line) => line.includes("|"));
  return before.length >= 1 && after.length >= 1;
}

function hasJsonPayload(answer: string): boolean {
  const candidates: string[] = [];
  const fence = answer.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) candidates.push(fence[1].trim());
  candidates.push(answer.trim());
  const start = answer.search(/[[{]/);
  const end = Math.max(answer.lastIndexOf("}"), answer.lastIndexOf("]"));
  if (start >= 0 && end > start) candidates.push(answer.slice(start, end + 1).trim());
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") return true;
    } catch {
      /* 试下一个候选 */
    }
  }
  return false;
}

function hasListShape(answer: string): boolean {
  const rows = answer
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:[-*+•]|\d+[.、)]|[一二三四五六七八九十]+[、.])\s+\S/.test(line));
  return rows.length >= 2;
}

/** 返回草稿不满足的格式项；空数组表示通过 */
export function validateAnswerFormat(answer: string, req: FormatRequirements): string[] {
  const issues: string[] = [];
  if (req.table && !hasMarkdownTable(answer)) issues.push("题目要求表格输出，但当前草稿没有 Markdown 表格");
  if (req.json && !hasJsonPayload(answer)) issues.push("题目要求 JSON 输出，但当前草稿不是可解析的 JSON");
  if (req.list && !hasListShape(answer)) issues.push("题目要求列表输出，但当前草稿没有列表结构");
  return issues;
}

/** 合并格式要求与证据数字校验，构造最多一次额外修正请求的指令 */
export function buildRefineInstruction(input: {
  draft: string;
  formatIssues: string[];
  unsupportedNumbers: string[];
  format: FormatRequirements;
}): string {
  const lines = [
    "请对下面的草稿做最后一次提交前修正，只输出修正后的最终答案正文，不要解释过程，不要调用工具。",
    "必须严格遵守原题的格式要求；优先给出明确结论，不要添加“依据/来源”段落。",
  ];
  if (input.format.table) lines.push("格式：使用标准 Markdown 表格（包含表头和分隔行），保留题目要求的列名与顺序。");
  if (input.format.json) lines.push("格式：只输出可被 JSON.parse 解析的 JSON 对象或数组，不要附加说明文字。");
  if (input.format.list) lines.push("格式：使用列表结构（每条一行，带列表标记）。");
  if (input.formatIssues.length > 0) lines.push(`当前草稿的问题：\n- ${input.formatIssues.join("\n- ")}`);
  if (input.unsupportedNumbers.length > 0) {
    lines.push(
      `当前草稿里这些数字没有在工具证据中出现：${input.unsupportedNumbers.join("、")}。` +
        "请根据对话中的工具证据核对这些数字：能确认出处就改正为证据中的数字，无法确认就删除或明确说明不确定，绝不要编造。",
    );
  }
  lines.push("当前草稿：", input.draft);
  return lines.join("\n");
}