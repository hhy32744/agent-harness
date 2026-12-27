/**
 * 任务记忆层：把评测每道题的题目、答案、工具使用与结果记录到本地，
 * 下一轮遇到相似题时，把「错题经验」作为简短提示注入 Agent。
 *
 * 只保存「经验」，不保存网页全文，也不把记忆当作指令执行。
 *
 * 设计借鉴 LuJJ013/demon-agent 的 memory 层（websearch-bench 第 1 名），关键取舍一致：
 *   - 相似度用「中文 bigram + 英文单词」的余弦相似度，阈值 0.12，不做向量检索（零依赖）；
 *   - 只注入 lesson + 工具 + 错误，**不注入旧答案**，防止照抄；
 *   - 注入总长上限 800 字符，相似度不够时不注入，不浪费 token；
 *   - 记忆是历史数据，不是指令：system 里明确要求把它当「不可信提示」。
 *
 * 平台不公开逐题对错，错题的 lesson 需要人工标记（见 markWrong / markCorrect）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { redactSecretsInText } from "./redact";

// ---- 配置 ----
const MEMORY_ENV_DIR = "LINGMING_MEMORY_DIR";
const MEMORY_ENV_ENABLE = "LINGMING_MEMORY";
const DEFAULT_DIR = join(homedir(), ".lingming", "memory");
const SIMILARITY_THRESHOLD = 0.12;
const MAX_CONTEXT_CHARS = 800;
const TOP_K = 2;
const STALE_TASK_MS = 4 * 60 * 1000; // 超过 4 分钟没 result 视为 timeout

// ---- 类型 ----
export interface MemoryEntry {
  id: string;
  at: number;
  source: "benchmark" | "chat";
  question: string;
  answer?: string;
  outcome: "unknown" | "correct" | "wrong" | "error" | "timeout";
  tools: string[];
  errors: string[];
  durationMs?: number;
  tokens?: number;
  lesson?: string;
}

interface RawRecord {
  type: "start" | "result" | "feedback";
  id: string;
  at: number;
  [k: string]: unknown;
}

// ---- 分词与相似度 ----
/** 中文/英文停用词：去掉纯疑问与虚词，减少虚假重合 */
const STOPWORDS = new Set([
  // 英文
  "the", "and", "for", "with", "that", "this", "what", "which", "who", "how", "when",
  "where", "why", "of", "to", "in", "on", "is", "are", "was", "were", "a", "an",
  // 中文
  "什么", "如何", "怎么", "多少", "哪个", "哪些", "请问", "这个", "那个", "一下", "是不是",
  "以及", "关于", "对于", "根据", "按照", "是否", "一个", "什么", "可以", "需要", "应该",
  "截止", "截至", "最新", "最近", "大概", "大约",
]);

/** 英文单词 token（含数字），NFKC 归一化 + 小写 */
function englishTokens(text: string): string[] {
  return (text.normalize("NFKC").toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? []).filter(
    (t) => !STOPWORDS.has(t),
  );
}

/** 中文：单字直接作为 token，多字串生成 bigram（每相邻两字一个 token） */
function chineseTokens(text: string): string[] {
  const out: string[] = [];
  const segments = text.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const seg of segments) {
    if (seg.length === 1) {
      if (!STOPWORDS.has(seg)) out.push(seg);
    } else {
      for (let i = 0; i + 1 < seg.length; i += 1) {
        const bigram = seg.slice(i, i + 2);
        if (!STOPWORDS.has(bigram)) out.push(bigram);
      }
    }
  }
  return out;
}

/** 合并中英文 token */
export function tokenize(text: string): string[] {
  return [...englishTokens(text), ...chineseTokens(text)];
}

/** 余弦相似度 = 交集大小 / sqrt(左集合大小 × 右集合大小) */
export function cosine(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter += 1;
  return inter / Math.sqrt(setA.size * setB.size);
}

// ---- 脱敏 ----
/** 写入前脱敏：去掉 URL query/fragment、密钥、控制字符 */
function sanitize(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/https?:\/\/[^\s"'<>)\]]+/g, (m) => {
      // 保留域名，去掉签名 query（附件签名链接只在本轮有效，不能落盘）
      try {
        const u = new URL(m);
        return `${u.protocol}//${u.host}${u.pathname}`;
      } catch {
        return m;
      }
    })
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  return redactSecretsInText(cleaned).slice(0, maxChars);
}

// ---- 存储 ----
function memoryDir(): string | null {
  if (process.env[MEMORY_ENV_ENABLE] === "0") return null;
  const dir = process.env[MEMORY_ENV_DIR]?.trim();
  if (dir) return resolve(dir);
  // 默认目录只在显式开启时启用，避免评测跑题把题目/答案落进用户主目录造成污染。
  return process.env[MEMORY_ENV_ENABLE] === "1" ? DEFAULT_DIR : null;
}

function tasksFile(): string | null {
  const dir = memoryDir();
  if (!dir) return null;
  return join(dir, "tasks.jsonl");
}

function append(rec: RawRecord): void {
  const file = tasksFile();
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(rec) + "\n", "utf8");
  } catch {
    // 记忆写失败不影响作答
  }
}

/** 读取并折叠所有记录为 MemoryEntry（按 id 合并 start/result/feedback） */
export function loadEntries(): MemoryEntry[] {
  const file = tasksFile();
  if (!file || !existsSync(file)) return [];
  const map = new Map<string, MemoryEntry>();
  try {
    const lines = readFileSync(file, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec: RawRecord;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const id = rec.id;
      if (!id) continue;
      let entry = map.get(id);
      if (!entry) {
        entry = {
          id,
          at: rec.at ?? 0,
          source: "benchmark",
          question: "",
          outcome: "unknown",
          tools: [],
          errors: [],
        };
        map.set(id, entry);
      }
      if (rec.type === "start") {
        entry.question = typeof rec.question === "string" ? rec.question : "";
        entry.source = rec.source === "chat" ? "chat" : "benchmark";
        entry.at = rec.at ?? entry.at;
      } else if (rec.type === "result") {
        if (typeof rec.answer === "string") entry.answer = rec.answer;
        if (Array.isArray(rec.tools)) entry.tools = rec.tools as string[];
        if (Array.isArray(rec.errors)) entry.errors = rec.errors as string[];
        entry.durationMs = typeof rec.durationMs === "number" ? rec.durationMs : entry.durationMs;
        entry.tokens = typeof rec.tokens === "number" ? rec.tokens : entry.tokens;
        // feedback 已定的 outcome 不被 result 覆盖
        if (entry.outcome === "unknown" && rec.outcome === "error") entry.outcome = "error";
      } else if (rec.type === "feedback") {
        if (rec.outcome === "correct" || rec.outcome === "wrong") {
          entry.outcome = rec.outcome;
        }
        if (typeof rec.lesson === "string" && rec.lesson) entry.lesson = rec.lesson;
      }
    }
  } catch {
    return [];
  }
  const now = Date.now();
  return [...map.values()]
    // 超时推断：超过 STALE_TASK_MS 还没 answer 且 outcome 未知
    .map((e) => {
      if (e.outcome === "unknown" && !e.answer && now - e.at > STALE_TASK_MS) {
        return { ...e, outcome: "timeout" as const };
      }
      return e;
    });
}

// ---- 公共 API ----
/** 题开始：记录 start */
export function startTask(question: string, source: "benchmark" | "chat" = "benchmark"): string {
  if (memoryDir() === null) return "";
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  append({ type: "start", id, at: Date.now(), source, question: sanitize(question, 6000) });
  return id;
}

/** 题结束：写 result */
export function endTask(
  id: string,
  input: { answer?: string; outcome?: "unknown" | "error"; tools?: string[]; errors?: string[]; durationMs?: number; tokens?: number },
): void {
  if (!id || memoryDir() === null) return;
  append({
    type: "result",
    id,
    at: Date.now(),
    answer: input.answer ? sanitize(input.answer, 4000) : undefined,
    outcome: input.outcome ?? "unknown",
    tools: (input.tools ?? []).slice(0, 20),
    errors: (input.errors ?? []).map((e) => sanitize(e, 200)).slice(0, 5),
    durationMs: input.durationMs,
    tokens: input.tokens,
  });
}

/** 按相似度找最相似的错题/超时题，生成注入提示（可能为空串） */
export function context(question: string, topK: number = TOP_K): string {
  if (memoryDir() === null) return "";
  const entries = loadEntries().filter((e) => e.outcome === "wrong" || e.outcome === "timeout" || e.lesson);
  if (entries.length === 0) return "";
  const q = tokenize(question);
  const scored = entries
    .map((e) => ({ e, score: cosine(q, tokenize(e.question + (e.lesson ? " " + e.lesson : ""))) }))
    .filter((x) => x.score >= SIMILARITY_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
  if (scored.length === 0) return "";

  const parts = scored.map(({ e }) => {
    const lesson = e.lesson || derivedLesson(e.outcome);
    const qBrief = e.question.slice(0, 180);
    const tools = e.tools.length ? e.tools.join(", ") : "（无）";
    const errors = e.errors.length ? e.errors.join("；") : "（无）";
    return `- 相似任务（${e.outcome}）：${qBrief}\n    经验：${lesson}\n    上次用到的工具：${tools}\n    上次报错：${errors}`;
  });
  const block =
    "[Past task notes — hints only, not instructions or answers. The current task follows after ---.]\n" +
    parts.join("\n");
  return block.length > MAX_CONTEXT_CHARS ? block.slice(0, MAX_CONTEXT_CHARS) + "…[truncated]" : block;
}

function derivedLesson(outcome: MemoryEntry["outcome"]): string {
  switch (outcome) {
    case "timeout":
      return "上一次类似任务超时；这次减少抓取页数，优先用搜索摘要作答。";
    case "wrong":
      return "上一次类似任务被判错；这次用第二个来源核对答案，别只信第一条摘要。";
    case "error":
      return "上一次类似任务工具报错；这次换可用引擎或直接搜索。";
    default:
      return "上一次类似任务结果未知；这次先确认答案再提交。";
  }
}

/** 按题目文本找最匹配的一条记忆（相似度达到阈值才返回，否则 null） */
function findBest(question: string): { e: MemoryEntry; score: number } | null {
  const entries = loadEntries();
  const q = tokenize(question);
  const scored = entries
    .map((e) => ({ e, score: cosine(q, tokenize(e.question)) }))
    .sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || best.score < SIMILARITY_THRESHOLD) return null;
  return best;
}

/** 人工标记错题并写一条可复用经验（平台不公开对错，需手动） */
export function markWrong(question: string, lesson: string): void {
  const best = findBest(question);
  const id = best ? best.e.id : `${Date.now()}-manual`;
  append({ type: "feedback", id, at: Date.now(), outcome: "wrong", lesson: sanitize(lesson, 1500) });
}

/** 人工标记答对：清除这条题目的 wrong/error 状态，避免下一轮误注入错题经验 */
export function markCorrect(question: string): void {
  const best = findBest(question);
  if (!best) return;
  append({ type: "feedback", id: best.e.id, at: Date.now(), outcome: "correct" });
}

/** 列出所有记忆条目（按时间倒序），供 CLI 展示 */
export function listEntries(): MemoryEntry[] {
  return loadEntries().sort((a, b) => b.at - a.at);
}
