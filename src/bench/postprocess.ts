/**
 * 提交前的通用答案后处理与校验（纯函数，便于离线测试）。
 *
 * 这里只做与具体题目无关的规则：
 * 1. 识别占位式答复与半成品草稿，避免把「任务超时/Retry once./计划稿」当最终答案；
 * 2. 识别题目显式要求的输出格式（Markdown 表格 / JSON / 列表）并校验草稿；
 * 3. 检查 Markdown 表格的行列完整性、空单元格与“未核实/待核实/未知”占位词；
 * 4. 抽取工具证据，找出草稿中没有出处的长数字与年龄数字。
 *
 * 不包含任何按具体题目、城市、机构写死的补全规则。
 */
import type { Message } from "../types";

const SHORT_NON_ANSWER_RE =
  /^(?:（?\s*)?(?:任务超时|任务执行失败|未能在限定轮次内|未能完成(?:任务|作答)|未能在预算内|无法确定[。.!！]?$|无法回答[。.!！]?$|没有找到(?:相关)?(?:信息|答案)[。.!！]?$|未找到(?:相关)?(?:信息|答案)[。.!！]?$|未查到(?:相关)?(?:信息|答案)[。.!！]?$|达到最大工具调用轮数|已达最大工具调用轮数|已到时间上限|I\s+(?:cannot|can't)\s+(?:determine|answer)|Unable\s+to\s+(?:determine|answer)|Retry\s+once[.!]?$|Timeout[.!]?$|Timed\s+out[.!]?$|Empty\s+response[.!]?$)/i;

const SCRATCHPAD_DRAFT_RE =
  /^(?:(?:Let\s+me|Let's|I'll|I\s+will|I\s+need|I\s+should|We\s+need|Next[,:\s]|First[,:\s]|Now\s+let|Wait[,:\s]|Search(?:ing)?\b|Looking\s+up|Let\s+me\s+search|The\s+user|They\s+ask|I\s+think)|(?:让我|我先|下一步|接下来|我需要|需要先|正在搜索|先搜|再搜|我来查|我先查))/i;

/** 仅凭内容判断是否为占位/失败式答复或明显未成形的过程草稿 */
export function isPlaceholderAnswer(raw: string): boolean {
  const text = raw.trim();
  if (!text) return true;
  if (SHORT_NON_ANSWER_RE.test(text)) return true;
  // 过程草稿/英文独白通常很短；长正文里出现 "Let me" 不误伤正常答案。
  if (text.length <= 180) {
    if (SCRATCHPAD_DRAFT_RE.test(text)) return true;
    if (/^(?:```(?:markdown)?\s*)?(?:\|[^\n]*\n?\|?\s*:?-{3,})?$/i.test(text)) return true;
    if (/^（?达到最大工具调用轮数/.test(text)) return true;
  }
  return false;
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

function splitTableRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|")) text = text.slice(0, -1);
  return text.split("|").map((cell) => cell.trim());
}

export interface MarkdownTable {
  header: string[];
  rows: string[][];
}

/** 解析答案中第一张标准 Markdown 表格；没有则返回 null */
export function parseMarkdownTable(answer: string): MarkdownTable | null {
  const lines = answer.split(/\r?\n/).map((line) => line.trim());
  const separator = lines.findIndex((line) => /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(line));
  if (separator < 0) return null;
  let headerIndex = -1;
  for (let i = separator - 1; i >= 0; i -= 1) {
    if (lines[i]!.includes("|") && !/^[-:|\s]+$/.test(lines[i]!)) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex < 0) return null;
  const header = splitTableRow(lines[headerIndex]!);
  const rows: string[][] = [];
  for (let i = separator + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.includes("|")) {
      // 表格后的说明/空行结束；若中间有空行后面还有表格行，也按表格延续处理
      if (rows.length > 0 && line === "") continue;
      if (rows.length > 0) break;
      continue;
    }
    if (/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/.test(line)) continue;
    rows.push(splitTableRow(line));
  }
  return rows.length > 0 ? { header, rows } : null;
}

function hasMarkdownTable(answer: string): boolean {
  return parseMarkdownTable(answer) !== null;
}

const PLACEHOLDER_CELL_RE =
  /^(?:未核实|未确认|未验证|未知|待核实|待确认|待查|待补充|待定|不详|未获取|未提供|未公布|未查到|无法确认|无法核实|无法获取|不确定|暂无|暂无数据|空缺|TBD|N\/A|NA|unknown|not\s+(?:verified|confirmed|available|found)|\?{1,3}|-{1,3}|—+|\/)$/i;
const PLACEHOLDER_INLINE_RE = /未核实|待核实|待确认|未确认|未验证|无法核实|无法确认|未获取|未提供|未查到|暂未核实/;

/** 单元格是否为空或占位词（只用于表格完整性检查，不用于正文） */
export function isPlaceholderCell(cell: string): boolean {
  const text = cell.replace(/[*_`]/g, "").trim();
  if (!text) return true;
  if (PLACEHOLDER_CELL_RE.test(text)) return true;
  return text.length <= 24 && PLACEHOLDER_INLINE_RE.test(text);
}

/** 统计 Markdown 表格中空单元格与占位单元格数量；非表格返回 0 */
export function countTablePlaceholderCells(answer: string): number {
  const table = parseMarkdownTable(answer);
  if (!table) return 0;
  let count = 0;
  for (const row of table.rows) {
    for (const cell of row) {
      if (isPlaceholderCell(cell)) count += 1;
    }
  }
  return count;
}

function parseSmallNumber(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (raw === "十") return 10;
  if (raw.includes("百")) return 100;
  const ten = raw.indexOf("十");
  if (ten >= 0) {
    const left = ten === 0 ? 1 : digits[raw[ten - 1]!] ?? 0;
    const rightChar = raw[ten + 1];
    const right = rightChar ? digits[rightChar] ?? 0 : 0;
    return left * 10 + right;
  }
  if (raw.length === 1) return digits[raw];
  return undefined;
}

/** 从题面推断显式的最小数据行数（仅识别 Top N / 前 N 名，以及“每年 + 年份区间”的乘积） */
export function detectExpectedMinRows(question: string): number | undefined {
  const q = question.replace(/\s+/g, " ");
  const m = /\btop\s*(\d+)\b/i.exec(q) ?? /前\s*([0-9一二三四五六七八九十百两]+)\s*(?:名|个|位|家|所|座|支|部|条|项)/.exec(q);
  if (!m) return undefined;
  const n = parseSmallNumber(m[1]!);
  if (!n || n < 2 || n > 200) return undefined;
  const years = /((?:19|20)\d{2})\s*(?:年)?\s*(?:[-–—~至到]|to)\s*((?:19|20)\d{2})\s*(?:年)?/i.exec(q);
  if (years && /每年|各年|每年度|each\s+year|annually|per\s+year/i.test(q)) {
    const start = Number(years[1]);
    const end = Number(years[2]);
    if (end >= start && end - start + 1 <= 20) return n * (end - start + 1);
  }
  return n;
}

function normalizeHeaderText(text: string): string {
  return text.replace(/[`*_\s"'“”‘’：:，,、（）()]/g, "").toLowerCase();
}

/** 校验 Markdown 表格完整性：列数一致、无占位/空单元格、行数满足显式 Top N 要求、表头覆盖题面指定列名 */
export function validateTableCompleteness(answer: string, question?: string): string[] {
  const table = parseMarkdownTable(answer);
  if (!table) return [];
  const issues: string[] = [];
  const colCount = table.header.length;
  if (colCount < 2) issues.push("Markdown 表格至少应有 2 列（表头或列名缺失）");
  const badRows = table.rows.filter((row) => row.length !== colCount).length;
  if (badRows > 0) issues.push(`Markdown 表格有 ${badRows} 行列数与表头（${colCount} 列）不一致`);

  let emptyCells = 0;
  let placeholderCells = 0;
  const examples: string[] = [];
  for (const row of table.rows) {
    for (const cell of row) {
      if (!cell.trim()) {
        emptyCells += 1;
        continue;
      }
      if (isPlaceholderCell(cell)) {
        placeholderCells += 1;
        const short = cell.trim().slice(0, 16);
        if (examples.length < 3 && !examples.includes(short)) examples.push(short);
      }
    }
  }
  if (emptyCells > 0) issues.push(`Markdown 表格有 ${emptyCells} 个空单元格，需用具体内容补全`);
  if (placeholderCells > 0) {
    issues.push(
      `Markdown 表格有 ${placeholderCells} 个占位/未核实单元格` +
        (examples.length ? `（如：${examples.join("、")}）` : "") +
        "，需补全为具体值而非占位词",
    );
  }

  if (question) {
    const expectedRows = detectExpectedMinRows(question);
    if (expectedRows && table.rows.length < expectedRows) {
      issues.push(`题目要求至少 ${expectedRows} 行数据，但表格只有 ${table.rows.length} 行`);
    }
    const colMatch = /(?:列名|表头|columns?)\s*(?:为|是|包括|包含|含|[:：])\s*([^\n。；;]+)/i.exec(question);
    if (colMatch) {
      const declared = colMatch[1]!
        .split(/\s*(?:按|顺序|格式|输出|呈现|排列)\b|[、,，;；\/|]/)
        .map((item) => item.replace(/^[\s"'“”‘’`]+|[\s"'“”‘’`]+$/g, "").trim())
        .filter((item) => item.length > 0 && item.length <= 24);
      if (declared.length >= 2 && declared.length <= 10) {
        const headerNorm = normalizeHeaderText(table.header.join("|"));
        const missing = declared.filter((name) => !headerNorm.includes(normalizeHeaderText(name)));
        if (missing.length > 0) issues.push(`表头缺少题目要求的列：${missing.join("、")}`);
      }
    }
  }
  return issues;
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

/** 返回草稿不满足的格式项；空数组表示通过。question 可选，用于检查 Top N 行数和表头列名。 */
export function validateAnswerFormat(answer: string, req: FormatRequirements, question?: string): string[] {
  const issues: string[] = [];
  const hasTable = hasMarkdownTable(answer);
  if (req.table && !hasTable) issues.push("题目要求表格输出，但当前草稿没有 Markdown 表格");
  if (req.json && !hasJsonPayload(answer)) issues.push("题目要求 JSON 输出，但当前草稿不是可解析的 JSON");
  if (req.list && !hasListShape(answer)) issues.push("题目要求列表输出，但当前草稿没有列表结构");
  if (hasTable) issues.push(...validateTableCompleteness(answer, question));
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
  if (input.format.table) {
    lines.push(
      "格式：使用标准 Markdown 表格（包含表头和分隔行），保留题目要求的列名与顺序，并补全题目要求的全部行。",
      "表格的每个单元格都必须有具体内容；禁止在单元格中保留“未核实、待核实、未知、未获取、未确认、无法确认”等占位词或空单元格。优先使用工具证据中的数字/名称；证据没有覆盖时用最可能的具体值补齐，不确定处只在表格之后用一句话说明。",
    );
  } else if (input.formatIssues.length > 0) {
    lines.push("如果答案或表格中出现占位词/空单元格，请用证据中的值或最可能的具体值替换；确实不确定时只在结尾用一句话说明。");
  }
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