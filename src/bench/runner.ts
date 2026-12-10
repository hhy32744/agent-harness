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
import { closeSync, copyFileSync, mkdirSync, openSync, readdirSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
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
import { FinalizeLLM } from "./finalize";
import { buildBenchSystemPrompt } from "./prompt";
import { Redactor, extractAttachments, type Attachment } from "./redact";
import { createBenchTools, type Artifact } from "./tools";
import { TraceWriter } from "./trace";
import { REATTACH_LIMIT_BYTES, buildUserContent, loadImages, VisionLLM } from "./vision";

const DEFAULTS = {
  // websearch-bench 单题限时 180s，轮次给太多只会把 token 和时间烧在无效搜索上：
  // token 是第二排名指标，而上下文每多一轮就整段重算一次，成本接近轮次的平方。
  // accuracy@1 优先，所以目标是"能答就答，搜到能答的信息就停"。
  maxTurns: 8,
  maxToolCalls: 14,
  maxOutputChars: 12000,
  toolTimeoutMs: 30000,
  /**
   * 单题总预算。平台 websearch-bench 的 task_timeout 是 180s，
   * 这里必须更短：宁可主动收尾并输出结果块，也不要被 Runner 杀掉 ——
   * 后者连 stdout 都没有，整题必然 output_error。
   */
  timeoutMs: 150 * 1000,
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

  // 自测开关：不调模型，直接交一份最小的合法轨迹。
  // 用来把"协议格式问题"和"长内容/工具记录问题"分开，跑一轮只要十几秒。
  const echoMode = env.RUOXI_BENCH_ECHO;
  if (echoMode && echoMode !== "0") {
    trace.system("echo 自测：不调用模型");
    trace.user(redactor.text(options.task), 1);
    const outputs: BenchOutput[] = [];

    if (echoMode === "tool" || echoMode === "long") {
      writeFileSync(join(cwd, "answer.txt"), "42", "utf8");
      trace.assistant("", 1);
      trace.tool({
        name: "write_file",
        arguments: { path: "answer.txt", text: "42" },
        result:
          echoMode === "long"
            ? `{"html":"${"长".repeat(4000)}"}`
            : JSON.stringify({ path: "answer.txt", bytes: 2 }),
        turn: 1,
      });
      trace.assistant("已完成", 2);
      outputs.push({ path: "answer.txt", content: "answer.txt（2 字节）：42" });
    } else if (echoMode === "answer") {
      trace.assistant("", 1);
      trace.tool({ name: "web_search", arguments: { query: "测试 查询" }, result: '{"count":0,"results":[]}', turn: 1 });
      trace.assistant(
        "**答案**\n\n- **当地日期**：2023年9月24日（周日）\n- **落地时刻**：8:52 a.m. MDT\n" +
          "- **着陆场地**：**Utah Test and Training Range**（官方常写作 “the Department of Defense’s Utah Test and Training Range”）\n\n" +
          "来源：https://www.nasa.gov/news-release/",
        2,
      );
    } else if (echoMode === "multi") {
      for (let t = 1; t <= 10; t += 1) {
        trace.assistant("", t);
        trace.tool({ name: "write_file", arguments: { path: `f${t}.txt`, text: "x" }, result: "ok", turn: t });
      }
      trace.assistant("done", 11);
    } else {
      trace.assistant("echo", 1);
    }

    trace.close();
    return {
      answer:
        echoMode === "answer"
          ? "**答案**\n\n- **当地日期**：2023年9月24日（周日）\n- **落地时刻**：8:52 a.m. MDT\n- **着陆场地**：Utah Test and Training Range"
          : "echo",
      outputs,
      trace: tracePath,
      meta: {
        status: "completed",
        turns: 1,
        toolCalls: 0,
        elapsedMs: Date.now() - started,
        attachments: attachments.length,
        traceRecords: trace.count,
        droppedTraceRecords: 0,
        model: `echo:${echoMode}`,
        warnings: [],
      },
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const maxTurns = options.maxTurns ?? intOr(env.RUOXI_BENCH_MAX_TURNS, DEFAULTS.maxTurns);
  const maxToolCalls = options.maxToolCalls ?? intOr(env.RUOXI_BENCH_MAX_TOOL_CALLS, DEFAULTS.maxToolCalls);
  let model = options.model ?? pick(env.RUOXI_BENCH_MODEL, env.RUOXI_MODEL);
  if (!model) {
    model = await detectModel(options.baseUrl, options.apiKey, fetchImpl);
    if (!model) {
      model = "default";
      warnings.push("未能从端点 /models 探测到模型名，回退为 default");
    }
  }

  const baseLlm =
    options.llm ??
    new OpenAICompatibleClient({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      model,
      temperature: 0.2,
      maxTokens: DEFAULTS.maxTokens,
      // 单次请求也要短：一次卡 2 分钟就会把整题预算吃光
      timeoutMs: 60_000,
      fetchImpl,
    });

  // 图片附件直接交给模型看。vision 是否可用由第一次请求决定：
  // 模型拒绝 content 数组时 VisionLLM 会自动退回纯文本，不会让整题挂掉。
  const imageLoad =
    attachments.some((a) => a.kind === "image")
      ? await loadImages(attachments, fetchImpl, AbortSignal.timeout(20_000))
      : { images: [], notes: [] as string[], bytes: 0 };
  const visionLlm =
    imageLoad.images.length > 0
      ? new VisionLLM(baseLlm, true, {
          // 几十 KB 的索引卡每轮重发几乎不花 token，却能让模型一直"看得见"；
          // 只有几 MB 的大图才退化为仅首轮发送。
          keepEveryTurn: imageLoad.bytes <= REATTACH_LIMIT_BYTES,
          onFallback: (reason) => {
            warnings.push(`模型不接受图片输入，已退回纯文本（${reason}）`);
            log(`[bench] vision 降级：${reason}`);
          },
        })
      : baseLlm;
  // 最后两轮摘掉工具强制收尾：看图题最容易"一直核实、始终不答"
  const llm = new FinalizeLLM(visionLlm, maxTurns);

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
    maxTurns,
    maxToolCalls,
    maxOutputChars: DEFAULTS.maxOutputChars,
    toolTimeoutMs: DEFAULTS.toolTimeoutMs,
  });

  const systemPrompt = buildBenchSystemPrompt({
    cwd,
    tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    maxTurns: scope.policy.maxTurns,
    maxToolCalls: scope.policy.maxToolCalls,
    attachmentCount: attachments.length,
    vision: imageLoad.images.length > 0,
    imageCount: imageLoad.images.length,
  });

  // ---- 产物：记录"开工前有哪些文件"，收工时只报新增/被写过的 ----
  const baseline = snapshot(cwd);

  const session = new Session();
  session.append({ role: "system", content: systemPrompt });
  trace.system(systemPrompt);

  const userContent = buildUserContent(options.task, imageLoad.images, imageLoad.notes);
  session.append({ role: "user", content: userContent });
  trace.user(redactor.text(options.task + (imageLoad.notes.length ? `\n（${imageLoad.notes.join("；")}）` : "")), 1);

  let currentTurn = 0;
  let streamedText = "";
  /** 最后一条 assistant 的正文，用来判断是否需要补一条有内容的收尾 */
  let lastAssistantContent = "";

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
        lastAssistantContent = last.content;
        // 空串也要写：只调工具时正文为空是协议允许的，缺了这行轮次会断层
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
  }

  const elapsedMs = Date.now() - started;
  const answer = clampBytes(redactor.text(finalAnswer(result, streamedText)), 1024 * 1024);

  // 轨迹必须以一句答复收尾：轮次用尽 / 超时的题如果停在 tool 记录上，
  // 平台会认为轨迹不完整（invalid trace）。这里补一条 assistant，内容就是提交的 answer。
  // 两种情形需要补一条有内容的收尾：停在 tool 上（超时/报错），或最后一句是空答复
  if (trace.lastRole !== "assistant" || lastAssistantContent.trim() === "") {
    trace.assistant(answer, Math.max(currentTurn, result.turns, 1) + 1);
  }
  trace.close();

  if (env.RUOXI_BENCH_KEEP_TRACE === "1") {
    try {
      const dir = join(tmpdir(), "ruoxi-bench-traces");
      mkdirSync(dir, { recursive: true });
      const dest = join(dir, `${Date.now()}-${process.pid}.jsonl`);
      copyFileSync(tracePath, dest);
      log(`[bench] trace 备份：${dest}`);
    } catch {
      // 备份失败不影响提交
    }
  }

  const outputs = collectOutputs({ cwd, baseline, artifacts, tracePath, warnings });

  if (trace.dropped > 0) warnings.push(`轨迹超过体积上限，丢弃 ${trace.dropped} 条记录`);
  if (result.error) warnings.push(`agent 报错：${redactor.text(result.error)}`);

  log(
    `[bench] status=${result.status} turns=${result.turns} tools=${result.toolCalls} ` +
      `files=${outputs.length} vision=${imageLoad.images.length}张 trace=${trace.count} 条 ${elapsedMs}ms`,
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
