/**
 * 评测单题执行器。
 *
 * 与 `ruoxi prompt` 的区别，不是为了"多一个模式"，而是这四件事必须做对：
 *   1) 端点与凭据完全由调用方给（--baseurl / --key），模型名不能靠猜；
 *   2) 轨迹要按平台的 jsonl 规范落盘，且每一步工具调用都要有完整参数与结果；
 *   3) 产物要在退出前收齐，并给每个文件写一句非空简介；
 *   4) 面向 stdout 的输出只能在 <hb_result> 里出现一个 JSON，其余日志走 stderr。
 *
 * 任何一步偷懒，平台都会判 output_error，所以这里写得比交互路径更"啰嗦"。
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { runAgentLoop, type LoopResult } from "../agent-loop";
import { OpenAICompatibleClient } from "../llm/openai-client";
import type { LLMClient } from "../llm/types";
import { Scope } from "../scope";
import { Session, type SessionEvent } from "../session";
import { ToolRegistry } from "../tools/registry";
import { DEFAULT_TOOL_NAMES, createToolset } from "../tools/toolset";
import { normalizeProvider } from "../tools/builtin/websearch";
import type { ToolContext, ToolDefinition } from "../tools/types";
import type { ToolCall, ToolMessage } from "../types";
import { buildBenchSystemPrompt } from "./prompt";
import { Redactor, extractAttachments, type Attachment } from "./redact";
import { createBenchTools, type Artifact } from "./tools";
import { TraceWriter } from "./trace";

const DEFAULTS = {
  maxTurns: 16,
  maxToolCalls: 48,
  maxOutputChars: 12000,
  toolTimeoutMs: 30000,
  /**
   * 单题总预算。比"平台可能给的最大时限"更保守：宁可我们主动收尾并输出结果块，
   * 也不要被 Runner 直接杀掉 —— 后者连 stdout 都没有，整题必然 output_error。
   */
  timeoutMs: 5 * 60 * 1000,
  maxTokens: 4096,
} as const;

export interface BenchRunOptions {
  baseUrl: string;
  apiKey: string;
  /** 完整提示词，原样保留空格、引号、换行与附件链接 */
  task: string;
  /** 本题工作目录；默认 process.cwd()（Runner 就是在这里启动的） */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** 显式指定模型（--model 或环境变量）；不填则从端点 /models 探测 */
  model?: string;
  llm?: LLMClient;
  fetchImpl?: typeof fetch;
  maxTurns?: number;
  maxToolCalls?: number;
  timeoutMs?: number;
  tracePath?: string;
  /** 过程日志；默认写 stderr，绝不能混进 stdout 的结果块 */
  log?: (line: string) => void;
}

export interface BenchOutput {
  path: string;
  content: string;
}

export interface BenchRunResult {
  answer: string;
  outputs: BenchOutput[];
  trace: string;
  meta: {
    status: LoopResult["status"];
    turns: number;
    toolCalls: number;
    elapsedMs: number;
    attachments: number;
    traceRecords: number;
    droppedTraceRecords: number;
    model: string;
    warnings: string[];
  };
}

export async function runBench(options: BenchRunOptions): Promise<BenchRunResult> {
  const started = Date.now();
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd ?? process.cwd());
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const warnings: string[] = [];

  const attachments = extractAttachments(options.task);
  const redactor = new Redactor({ secrets: [options.apiKey], attachments });

  const tracePath = options.tracePath ?? join(cwd, "trace.jsonl");
  const trace = new TraceWriter(tracePath, redactor);

  const fetchImpl = options.fetchImpl ?? fetch;
  let model = options.model ?? pick(env.RUOXI_BENCH_MODEL, env.RUOXI_MODEL);
  if (!model) {
    model = await detectModel(options.baseUrl, options.apiKey, fetchImpl);
    if (!model) {
      model = "default";
      warnings.push("未能从端点 /models 探测到模型名，回退为 default");
    }
  }

  const llm =
    options.llm ??
    new OpenAICompatibleClient({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      model,
      temperature: 0.2,
      maxTokens: DEFAULTS.maxTokens,
      timeoutMs: 120000,
      fetchImpl,
    });

  // ---- 工具：文件工具在前，网页工具在后（模型更倾向先落文件） ----
  const toolset = createToolset([...DEFAULT_TOOL_NAMES], {
    searchEndpoint: pick(env.RUOXI_SEARCH_ENDPOINT),
    searchProvider: normalizeProvider(env.RUOXI_SEARCH_PROVIDER),
    fetchImpl,
  });
  // 产物回调必须在构造时传入，所以这里先建表、再建"带记账"的文件工具
  const artifacts = new Map<string, Artifact & { text?: string }>();
  const recordArtifact = (a: Artifact & { text?: string }): void => {
    artifacts.set(a.path, a);
  };
  const tools: ToolDefinition[] = [...createBenchTools({ cwd, fetchImpl, onArtifact: recordArtifact })];
  for (const tool of toolset) tools.push(tool);

  const scope = new Scope({
    allowedTools: tools.map((t) => t.name),
    // 评测题的附件在任意域名下，不能预设白名单；内网地址仍由 scope 拦
    allowedHosts: undefined,
    maxTurns: options.maxTurns ?? intOr(env.RUOXI_BENCH_MAX_TURNS, DEFAULTS.maxTurns),
    maxToolCalls: options.maxToolCalls ?? intOr(env.RUOXI_BENCH_MAX_TOOL_CALLS, DEFAULTS.maxToolCalls),
    maxOutputChars: DEFAULTS.maxOutputChars,
    toolTimeoutMs: DEFAULTS.toolTimeoutMs,
  });

  const systemPrompt = buildBenchSystemPrompt({
    cwd,
    tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    maxTurns: scope.policy.maxTurns,
    maxToolCalls: scope.policy.maxToolCalls,
    attachmentCount: attachments.length,
  });

  // ---- 产物：记录"开工前有哪些文件"，收工时只报新增/被写过的 ----
  const baseline = snapshot(cwd);

  const session = new Session();
  session.append({ role: "system", content: systemPrompt });
  trace.system(systemPrompt);

  session.append({ role: "user", content: options.task });
  trace.user(redactor.text(options.task), 1);

  let currentTurn = 0;
  let streamedText = "";

  const registry = new TracingRegistry(trace, () => currentTurn);
  // 旁路只是"多记一笔"，工具表必须真的装进去 —— 漏这一步所有调用都会判未知工具
  registry.register(...tools);

  const onEvent = (event: SessionEvent): void => {
    if (event.type === "assistant.message") {
      currentTurn = Number(event.data.turn ?? currentTurn) || currentTurn;
      // 事件里只有 preview，完整正文从会话末尾取（append 发生在 emit 之前）
      const last = session.messages[session.messages.length - 1];
      if (last?.role === "assistant") {
        streamedText = last.content;
        trace.assistant(last.content, currentTurn);
      }
    }
  };

  const budgetMs = options.timeoutMs ?? intOr(env.RUOXI_BENCH_TIMEOUT_MS, DEFAULTS.timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`本题超过 ${budgetMs}ms 预算`)), budgetMs);

  let result: LoopResult;
  try {
    result = await runAgentLoop({
      llm,
      registry,
      session,
      scope,
      signal: controller.signal,
      onEvent,
    });
  } finally {
    clearTimeout(timer);
    trace.close();
  }

  const elapsedMs = Date.now() - started;
  const answer = clampBytes(redactor.text(finalAnswer(result, streamedText)), 1024 * 1024);
  const outputs = collectOutputs({ cwd, baseline, artifacts, tracePath, warnings });

  if (trace.dropped > 0) warnings.push(`轨迹超过体积上限，丢弃 ${trace.dropped} 条记录`);
  if (result.error) warnings.push(`agent 报错：${redactor.text(result.error)}`);

  log(
    `[bench] status=${result.status} turns=${result.turns} tools=${result.toolCalls} ` +
      `files=${outputs.length} trace=${trace.count} 条 ${elapsedMs}ms`,
  );

  return {
    answer,
    outputs,
    trace: tracePath,
    meta: {
      status: result.status,
      turns: result.turns,
      toolCalls: result.toolCalls,
      elapsedMs,
      attachments: attachments.length,
      traceRecords: trace.count,
      droppedTraceRecords: trace.dropped,
      model,
      warnings,
    },
  };
}

/**
 * 工具层的轨迹旁路。
 * 只靠 session 事件记不到完整参数与结果（事件里是 preview），
 * 所以在 registry 这一层拦一次，拒绝/超时/异常也都能留下记录。
 */
class TracingRegistry extends ToolRegistry {
  constructor(
    private readonly trace: TraceWriter,
    private readonly getTurn: () => number,
  ) {
    super();
  }

  override async invoke(call: ToolCall, ctx: ToolContext): Promise<ToolMessage> {
    const started = Date.now();
    const message = await super.invoke(call, ctx);
    this.trace.tool({
      name: call.name,
      arguments: traceArguments(call),
      result: message.content,
      turn: this.getTurn() || 1,
      endTime: Date.now(),
    });
    if (message.isError) {
      // 失败的调用也让上层看见（stderr 一行，便于本地排查）
      ctx.logger("bench.tool_error", { name: call.name, ms: Date.now() - started });
    }
    return message;
  }
}

/** JSON 解析失败的调用也要有对象形态的 arguments，否则平台校验不过 */
function traceArguments(call: ToolCall): Record<string, unknown> {
  if (call.rawArgs === undefined) return call.args;
  try {
    const parsed: unknown = JSON.parse(call.rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 落到下面的兜底
  }
  return { _raw_arguments: call.rawArgs.slice(0, 2000) };
}

function finalAnswer(result: LoopResult, streamed: string): string {
  // 模型偶尔会照抄提示词里的标签，剥掉它，否则 stdout 会出现第二对标记
  const text = (result.text || streamed || "").replace(/<\/?hb_result>/gi, "").trim();
  if (text) return clampBytes(text, 1024 * 1024);
  if (result.status === "aborted") return "任务超时，未能在预算内给出最终答复。";
  if (result.status === "error") return `任务执行失败：${result.error ?? "未知错误"}`;
  return "未能在限定轮次内给出最终答复。";
}

interface CollectInput {
  cwd: string;
  baseline: Set<string>;
  artifacts: Map<string, Artifact & { text?: string }>;
  tracePath: string;
  warnings: string[];
}

/** 最多 100 个文件、合计 ≤ 11 MiB；write_file 的产物优先，其余按体积从小到大 */
function collectOutputs(input: CollectInput): BenchOutput[] {
  const { cwd, baseline, artifacts, tracePath, warnings } = input;
  const traceAbs = resolve(tracePath);

  const current = new Set<string>();
  for (const p of snapshot(cwd)) current.add(p);
  for (const p of artifacts.keys()) current.add(resolve(p));

  const candidates = [...current]
    .filter((p) => p !== traceAbs)
    .filter((p) => {
      try {
        return statSync(p).isFile();
      } catch {
        warnings.push(`产物已不存在：${redactorPath(p, cwd)}`);
        return false;
      }
    })
    .map((p) => ({ abs: p, bytes: safeSize(p), written: artifacts.has(p), hint: artifacts.get(p)?.text }));

  const ranked = candidates.sort((a, b) => {
    if (a.written !== b.written) return a.written ? -1 : 1;
    if (a.written && b.written) return 0;
    return a.bytes - b.bytes;
  });

  const out: BenchOutput[] = [];
  let total = 0;
  for (const item of ranked) {
    if (out.length >= 100) {
      warnings.push("产物超过 100 个，其余未提交");
      break;
    }
    // 空文件不是有意义的产物；只保留工具显式写过的（哪怕是空的）
    if (item.bytes === 0 && !item.written) continue;
    if (item.bytes > 8 * 1024 * 1024 && !item.written) {
      warnings.push(`跳过过大的非产物文件：${redactorPath(item.abs, cwd)}（${item.bytes} 字节）`);
      continue;
    }
    if (total + item.bytes > 11 * 1024 * 1024) {
      warnings.push(`产物合计超过 11 MiB，跳过 ${redactorPath(item.abs, cwd)}`);
      continue;
    }
    total += item.bytes;
    out.push({ path: submitPath(item.abs, cwd), content: describeArtifact(item.abs, item.bytes, item.hint) });
  }
  return out;
}

/** 工作目录内用相对路径（保留目录结构），在外面才退化成绝对路径 */
function submitPath(abs: string, cwd: string): string {
  const rel = relative(cwd, abs);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) return abs;
  return rel.split(sep).join("/");
}

function describeArtifact(abs: string, bytes: number, hint?: string): string {
  const name = basename(abs);
  if (hint !== undefined) {
    const oneLine = squash(hint);
    return oneLine ? `${name}（${bytes} 字节）：${oneLine}` : `${name}（${bytes} 字节）：文本文件`;
  }
  if (bytes === 0) return `${name}：空文件（0 字节）`;

  const head = readHead(abs, 4096);
  if (!head.includes(0)) {
    const text = squash(head.toString("utf8"));
    if (text) return `${name}（${bytes} 字节）：${text}`;
  }
  const ext = extname(abs).replace(/^\./, "");
  return `${name}（${bytes} 字节，${ext ? `${ext} 文件` : "二进制文件"}）`;
}

/** 只读文件头，避免为了写一句简介把整个大文件读进内存 */
function readHead(abs: string, bytes: number): Buffer {
  const fd = openSync(abs, "r");
  try {
    const buf = Buffer.allocUnsafe(bytes);
    const read = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function squash(text: string, max = 100): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function snapshot(cwd: string): Set<string> {
  const out = new Set<string>();
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile()) out.add(resolve(full));
    }
  };
  walk(cwd, 0);
  return out;
}

function safeSize(abs: string): number {
  try {
    return statSync(abs).size;
  } catch {
    return 0;
  }
}

/** 只用于警告文本，别把完整绝对路径带进日志 */
function redactorPath(abs: string, cwd: string): string {
  return submitPath(abs, cwd);
}

function clampBytes(text: string, limit: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= limit) return text;
  return buf.subarray(0, limit).toString("utf8");
}

function intOr(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function pick(...values: Array<string | undefined>): string | undefined {
  for (const v of values) {
    if (v !== undefined && v.trim() !== "") return v.trim();
  }
  return undefined;
}

/**
 * 平台说"模型由平台指定"，但请求体里仍要带一个 model 字段。
 * 先问端点要一份真实列表，比自己猜一个名字稳；探测失败不阻塞作答。
 */
async function detectModel(baseUrl: string, apiKey: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!resp.ok) return undefined;
    const data = (await resp.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string }> };
    const list = data.data ?? data.models ?? [];
    const id = list.find((m) => typeof m.id === "string" && m.id)?.id;
    return id;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export type { Attachment };
