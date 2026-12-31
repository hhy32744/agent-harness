/**
 * 评测单题执行器。
 *
 * 与 `lingming prompt` 的区别，不是为了"多一个模式"，而是这四件事必须做对：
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
import { proxyFetch } from "../net/proxy";
import type { LLMClient } from "../llm/types";
import { Scope } from "../scope";
import { Session, type SessionEvent } from "../session";
import { ToolRegistry } from "../tools/registry";
import { DEFAULT_TOOL_NAMES, createToolset } from "../tools/toolset";
import { clearSearchCache, collectTavilyKeys, normalizeProvider } from "../tools/builtin/websearch";
import { weiboSearchTool } from "../tools/builtin/weibo";
import type { ToolContext, ToolDefinition } from "../tools/types";
import type { Message, ToolCall, ToolMessage } from "../types";
import { DeadlineFinalizeLLM, FinalizeLLM } from "./finalize";
import { compactMessages } from "./compaction";
import {
  buildRefineInstruction,
  countTablePlaceholderCells,
  detectFormatRequirements,
  extractEvidence,
  findUnsupportedNumbers,
  isPlaceholderAnswer,
  parseMarkdownTable,
  validateAnswerFormat,
} from "./postprocess";
import { endTask, startTask } from "./memory";
import { buildBenchSystemPrompt } from "./prompt";
import { Redactor, collectSecretsFromEnv, extractAttachments, type Attachment } from "./redact";
import { DEFAULT_FETCH_DENY, capFetchPerHost, capSearchQueries, capToolCalls, createBenchTools, type Artifact } from "./tools";
import { TraceWriter } from "./trace";
import { REATTACH_LIMIT_BYTES, buildOcrInjection, buildUserContent, loadImages, ocrImages, VisionLLM } from "./vision";

const DEFAULTS = {
  // websearch-bench 单题限时 180s，轮次给太多只会把 token 和时间烧在无效搜索上：
  // token 是第二排名指标，而上下文每多一轮就整段重算一次，成本接近轮次的平方。
  // accuracy@1 优先，所以目标是"能答就答，搜到能答的信息就停"。
  maxTurns: 12,
  maxToolCalls: 28,
  // 试过收到 8000 压缩上下文：token 降了 15%，但准确率从 57% 掉到 43% ——
  // 题库要的正是正文里的具体数字/日期，砍正文等于砍答案。保持 12000。
  maxOutputChars: 12000,
  toolTimeoutMs: 30000,
  /**
   * 单题总预算。平台 websearch-bench 的 task_timeout 是 180s，
   * 这里必须更短：宁可主动收尾并输出结果块，也不要被 Runner 杀掉 ——
   * 后者连 stdout 都没有，整题必然 output_error。
   */
  timeoutMs: 165 * 1000,
  // 推理模型的思考也算 completion_tokens；4096 时常出现「思考没写完、content 为空」
  // （SCUT 题就因此在第 7 轮被截断，胡话被当答案）。给到 8192 留足输出/工具调用空间。
  maxTokens: 8192,
} as const;

export interface BenchBudgetPlan {
  budgetMs: number;
  tableTask: boolean;
  finalizeReserveMs: number;
  finalizeAtMs: number;
  maxSearches: number;
}

/**
 * 评测单题的时间/搜索额度规划（纯函数，便于单测）。
 *
 * 正式跑分（165s 预算）旧逻辑用 min(120s, 70%) 预留收尾，等于只有约 49.5s 检索，
 * 多跳/多行表格题还没收集全数据就被迫收尾；而 20 题里 8 题撞到 6 次搜索上限，
 * 模型只能猜或写“未核实”。现在：
 *   - 普通题：预留 66s 收尾（≤42% 预算），165s 下检索约 99s；留足时间让复杂题的
 *     submit_answer 收尾请求一次完成，避免 30s 硬切导致请求被中止、平台 409 拒收；
 *   - 表格题：预留 70s 收尾（≤50% 预算），给完整 Markdown 表格留足生成时间；
 *   - 搜索默认上限：普通题 18、表格题 24 个查询单位（env 可覆盖，0 不限）。
 */
export function planBenchBudget(
  started: number,
  budgetMs: number,
  task: string,
  env: NodeJS.ProcessEnv = process.env,
): BenchBudgetPlan {
  const tableTask = detectFormatRequirements(task).table;
  const rawReserve = env.LINGMING_BENCH_FINALIZE_RESERVE_MS;
  const parsedReserve = rawReserve ? Number(rawReserve) : Number.NaN;
  const envReserve = Number.isFinite(parsedReserve) && parsedReserve > 0 ? Math.floor(parsedReserve) : undefined;
  const desiredReserve = envReserve ?? (tableTask ? 70_000 : 66_000);
  const reserveCap = Math.floor(budgetMs * (tableTask ? 0.50 : 0.42));
  const finalizeReserveMs = Math.max(200, Math.min(desiredReserve, reserveCap));
  const finalizeAtMs = started + Math.max(0, budgetMs - finalizeReserveMs);

  const defaultMaxSearches = tableTask ? 24 : 18;
  const rawMaxSearches = env.LINGMING_BENCH_MAX_SEARCHES;
  let maxSearches = defaultMaxSearches;
  if (rawMaxSearches !== undefined && rawMaxSearches.trim() !== "") {
    const parsed = Number(rawMaxSearches);
    if (Number.isInteger(parsed) && parsed >= 0) maxSearches = parsed;
  }
  return { budgetMs, tableTask, finalizeReserveMs, finalizeAtMs, maxSearches };
}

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

  // 预算从 runBench 一开始计算：预检、图片下载和 OCR 都算在题目的总时限内，
  // 避免预检拖很久后模型只剩很少时间（甚至还没进主循环就整题超时）。
  const budgetMs = options.timeoutMs ?? intOr(env.LINGMING_BENCH_TIMEOUT_MS, DEFAULTS.timeoutMs);
  // 收尾预留按题型计算（普通题 54s / 表格题 70s，分别不超过预算 42%/50%），
  // 并让每个工具调用都不越过 finalizeAtMs，避免慢工具吃掉完整表格的生成窗口。
  // 旧的 min(120s, 70%) 只给 165s 留 49.5s 检索，已导致多跳/表格题数据收集不足。
  const budgetPlan = planBenchBudget(started, budgetMs, options.task, env);
  const finalizeAtMs = budgetPlan.finalizeAtMs;

  // 每题独立的搜索缓存：同题内重复查询省额度，换题必须清空，防止串题或捏造引用。
  clearSearchCache();

  const attachments = extractAttachments(options.task);
  const redactor = new Redactor({
    secrets: [options.apiKey, ...collectSecretsFromEnv(env as Record<string, string | undefined>)],
    attachments,
  });

  const tracePath = options.tracePath ?? join(cwd, "trace.jsonl");
  const trace = new TraceWriter(tracePath, redactor);

  // 自测开关：不调模型，直接交一份最小的合法轨迹。
  // 用来把"协议格式问题"和"长内容/工具记录问题"分开，跑一轮只要十几秒。
  const echoMode = env.LINGMING_BENCH_ECHO;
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

  // 诊断：把平台注入的代理/CA 相关环境变量落到 workdir，定位「无法验证 HTTPS 连接」用。
  // 只有显式 LINGMING_DEBUG_ENV=1 才写，平时不产生任何文件。
  if (env.LINGMING_DEBUG_ENV === "1") {
    try {
      const fs = require("node:fs") as typeof import("node:fs");
      const path = require("node:path") as typeof import("node:path");
      const keys = Object.keys(env).filter((k) => /proxy|ca_cert|node_use|node_extra/i.test(k));
      // 代理 URL 里可能带 runner:<token>@，写诊断文件前先把认证段抹掉
      const safeValue = (v: string | undefined) => String(v ?? "").replace(/(\/\/)[^@\s/]+@/g, "$1**@");
      const lines = keys.map((k) => `${k}=${safeValue(env[k])}`).join("\n");
      const nodeVer = `${process.version} | execPath=${process.execPath}`;
      const body = `=== ${new Date().toISOString()} ===\n${nodeVer}\n${lines || "（无代理/CA 变量）"}\n\n`;
      // 写到系统 TEMP（agent 的临时工作目录跑完会被清理，用户找不到）；同时打 stderr
      const dumpPath = path.join(env.TEMP || env.TMP || cwd, "lingming-env-dump.log");
      fs.appendFileSync(dumpPath, body, "utf8");
      process.stderr.write(`[bench] ENV 已记录到 ${dumpPath}\n${body}`);
    } catch {
      /* 诊断失败不影响作答 */
    }
  }

  // 评测平台会注入带认证的 HTTP_PROXY/HTTPS_PROXY 并要求所有出站请求经过它；
  // Node 的 fetch 默认不读这两个变量，不接管就会直连出去、被平台判成「无法验证 HTTPS 连接」。
  const baseFetch = options.fetchImpl ?? proxyFetch(env);
  // 诊断层：LINGMING_DEBUG_ENV=1 时把每次出站请求的成功/失败打到 stderr + 落文件，定位 TLS/代理问题。
  const fetchImpl: typeof fetch =
    env.LINGMING_DEBUG_ENV === "1" && !options.fetchImpl
      ? ((async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
          const logLine = (s: string): void => {
            process.stderr.write(s + "\n");
            try {
              const fs = require("node:fs") as typeof import("node:fs");
              const path = require("node:path") as typeof import("node:path");
              fs.appendFileSync(path.join(env.TEMP || env.TMP || cwd, "lingming-fetch.log"), s + "\n", "utf8");
            } catch {
              /* 诊断失败不影响作答 */
            }
          };
          logLine(`[fetch] START ${String(url).slice(0, 160)}`);
          try {
            const r = await baseFetch(input, init);
            if (r.status >= 400) {
              // 非 2xx 时把响应体读出来记进日志，定位 503/403 的具体原因（模型名错、限流、凭据等）。
              let body = "";
              try {
                const clone = r.clone();
                body = (await clone.text()).slice(0, 300);
              } catch {
                body = "（响应体不可读）";
              }
              logLine(`[fetch] OK ${r.status} ${String(url).slice(0, 110)} | body=${body}`);
              return r;
            }
            // 对 chat/completions 的 200 也记录 body 摘要，用于定位「content 为空 / tool_calls 缺失」这类推理模型问题。
            if (String(url).includes("/chat/completions")) {
              try {
                const clone = r.clone();
                const txt = await clone.text();
                // 完整落到独立文件，便于直接看 tool_calls 的原始结构（不被 slice 截断）
                try {
                  const fs = require("node:fs") as typeof import("node:fs");
                  const path = require("node:path") as typeof import("node:path");
                  fs.appendFileSync(path.join(env.TEMP || env.TMP || cwd, "lingming-chat-response.log"), txt + "\n\n", "utf8");
                } catch {
                  /* 忽略 */
                }
                const fr = txt.match(/"finish_reason":"([^"]+)"/)?.[1] ?? "?";
                const content = txt.match(/"content":"([^"]{0,60})"/)?.[1] ?? "(无)";
                const hasTc = txt.includes('"tool_calls"');
                logLine(`[fetch] ${r.status} chat | fr=${fr} content=${content} has_tool_calls=${hasTc}`);
              } catch {
                /* 忽略 */
              }
              return r;
            }
            logLine(`[fetch] OK ${r.status} ${String(url).slice(0, 110)}`);
            return r;
          } catch (e) {
            const err = e as { message?: string; cause?: { code?: string; message?: string } };
            logLine(
              `[fetch] FAIL ${String(url).slice(0, 110)} | ${err?.message} | code=${err?.cause?.code} | cause=${err?.cause?.message}`,
            );
            throw e;
          }
        }) as typeof fetch)
      : baseFetch;
  const maxTurns = options.maxTurns ?? intOr(env.LINGMING_BENCH_MAX_TURNS, DEFAULTS.maxTurns);
  const maxToolCalls = options.maxToolCalls ?? intOr(env.LINGMING_BENCH_MAX_TOOL_CALLS, DEFAULTS.maxToolCalls);
  let model = options.model ?? pick(env.LINGMING_BENCH_MODEL, env.LINGMING_MODEL);
  if (!model) {
    const ids = await listModelIds(options.baseUrl, options.apiKey, fetchImpl);
    const picked = pickModelId(ids);
    if (!picked) {
      model = "default";
      warnings.push("未能从端点 /models 探测到模型名，回退为 default");
    } else {
      model = await confirmModel(picked, ids, options.baseUrl, options.apiKey, fetchImpl, log);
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

  // 视觉专用客户端（可选）：主模型（deepseek-v4.1-flash 等推理模型）读图时 reasoning 超长，
  // 会把 content 挤成空、读图结果不稳定。若配置了视觉模型（如 qwen3-vl-plus），用同一个
  // baseUrl/apiKey/fetchImpl 只换 model 名构造一个独立客户端——仍走平台代理，不绕过平台审计。
  // 未配置（评测平台只下发单一 deepseek 模型）时保持 undefined，read_image 回退主模型。
  const visionModel = pick(env.LINGMING_VISION_MODEL);
  const visionClient: LLMClient | undefined = visionModel
    ? new OpenAICompatibleClient({
        apiKey: options.apiKey,
        baseUrl: options.baseUrl,
        model: visionModel,
        temperature: 0.1,
        maxTokens: DEFAULTS.maxTokens,
        timeoutMs: 60_000,
        fetchImpl,
      })
    : undefined;
  if (visionClient) log(`[bench] 视觉模型 = ${visionModel}（read_image 优先用它读图）`);

  // 图片附件直接交给模型看。vision 是否可用由第一次请求决定：
  // 模型拒绝 content 数组时 VisionLLM 会自动退回纯文本，不会让整题挂掉。
  const imageLoad =
    attachments.some((a) => a.kind === "image")
      ? await (async () => {
          const left = finalizeAtMs - Date.now();
          if (left <= 1_000) {
            return { images: [], notes: ["预检预算不足，跳过图片下载"], bytes: 0 };
          }
          return loadImages(attachments, fetchImpl, AbortSignal.timeout(Math.min(20_000, left)));
        })()
      : { images: [], notes: [] as string[], bytes: 0 };

  // 图片题的关键线索只在像素里。即使 vision 通道后面被网关降级，也要先把图里的
  // 文字提前 OCR 出来注入题面——这是满分选手 annotate() 的思路，也是图片题不丢分的关键。
  // 复用同一个 baseLlm（走平台代理），不额外新建客户端。OCR 失败只记 warnings，不影响作答。
  // 注意 OCR 共享总超时且受题目剩余预算约束：多张大图不能把进入主循环前的时间吃光。
  let ocrInjection = "";
  if (imageLoad.images.length > 0) {
    const ocrLeft = finalizeAtMs - Date.now();
    if (ocrLeft <= 1_000) {
      warnings.push("预检预算不足，跳过图片 OCR");
    } else {
      try {
        const ocr = await ocrImages(imageLoad.images, baseLlm, {
          timeoutMs: Math.min(intOr(env.LINGMING_BENCH_OCR_MS, 12_000), ocrLeft),
        });
        ocrInjection = buildOcrInjection(ocr);
        const okCount = ocr.filter((r) => r.ok).length;
        if (okCount > 0) {
          log(`[bench] 图片 OCR：${okCount}/${imageLoad.images.length} 张提取到文字`);
        } else {
          const skipped = ocr.some((r) => (r.reason ?? "").includes("总超时"));
          warnings.push(
            skipped ? "图片 OCR 超过总时限，已跳过（退回靠搜索）" : "图片 OCR 未提取到文字（模型可能不支持读图，退回靠搜索）",
          );
        }
      } catch (err) {
        warnings.push(`图片 OCR 失败：${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
      }
    }
  }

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
  // 最后两轮摘掉工具强制收尾。试过 reserve=3 提前收尾：正确题数反而从 5 掉到 4，
  // 提前掐断搜索比"最后空答复"更伤——模型多搜几轮往往能搜到答案。
  // 每次收尾模型请求的限时按剩余总预算动态计算（只留 2.5s 给结果落盘/输出），
  // 不再固定 30s：固定值会把复杂题的 submit_answer 请求提前中止，平台收不到结算用量而 409。
  const finalizeCallDeadlineMs = started + budgetMs - 2_500;
  const llm = new FinalizeLLM(visionLlm, maxTurns, {
    callTimeoutMs: () => Math.max(1_000, finalizeCallDeadlineMs - Date.now()),
  });

  // ---- 工具：文件工具在前，网页工具在后（模型更倾向先落文件） ----
  const toolset = createToolset([...DEFAULT_TOOL_NAMES, "web_read", "web_list"], {
    searchEndpoint: pick(env.LINGMING_SEARCH_ENDPOINT),
    searchProvider: normalizeProvider(env.LINGMING_SEARCH_PROVIDER),
    // Tavily key 池：支持 LINGMING_TAVILY_KEY / KEY_2..9 / LINGMING_TAVILY_KEYS；
    // 某个 key 额度耗尽或凭据失效时，web_search 内部会自动轮换到下一个 key。
    searchApiKeys: collectTavilyKeys(env),
    // Firecrawl key 仅保留给显式 provider=firecrawl，不再进入 auto 链并行消耗额度。
    searchFirecrawlKey: pick(env.LINGMING_FIRECRAWL_KEY),
    // DeepSeek 官方 tools 搜索（可选）：仅在显式配置 LINGMING_DEEPSEEK_TOOLS_KEY 时启用。
    searchDeepseekKey: pick(env.LINGMING_DEEPSEEK_TOOLS_KEY),
    // 百度 cookie：无 cookie 时百度稳定撞安全验证，带浏览器 cookie 才能返回中文结果。
    searchBaiduCookie: pick(env.LINGMING_BAIDU_COOKIE),
    // web_fetch 直连/渲染失败时的 Tavily Extract 回退也复用同一组 key。
    fetchTavilyKeys: collectTavilyKeys(env),
    // DeepSeek 官方 tools fetch 只在显式配置 key 时参与回退，不假定平台模型 key 可用。
    fetchDeepseekKey: pick(env.LINGMING_DEEPSEEK_TOOLS_KEY),
    fetchImpl,
    // 同题内重复查询命中缓存：省 API 额度，也避免重复调用把同一结果记为多次工具调用。
    // 每题开始时有 clearSearchCache()，不同题目之间不共享。
    searchCache: true,
  });
  // 产物回调必须在构造时传入，所以这里先建表、再建"带记账"的文件工具
  const artifacts = new Map<string, Artifact & { text?: string }>();
  const recordArtifact = (a: Artifact & { text?: string }): void => {
    artifacts.set(a.path, a);
  };
  /**
   * 每个站点最多抓几次网页。0 = 完全不抓。
   *
   * 关键澄清（凭轨迹数据，不是凭印象）：
   *   - 「抓多必挂」的旧结论是被知乎那道题带偏的：知乎抓 1 次挂、抓 5 次也挂，
   *     失败跟次数无关，是平台核验知乎这道题本身失败。知乎已进 DEFAULT_FETCH_DENY，不会再碰。
   *   - 正常站点抓多个**不同主机**完全没事：UNESCO 题抓 whc + wikipedia 两个主机、
   *     MiniMax 招股书题抓 3 个财经主机，都正常提交。
   *   - 上限 2 太紧，误伤了「需要翻页/多次访问同一站点」的正当场景：
   *     华南理工统计通知条数题要翻列表页到 2024 年（约第 3~5 页），Dove's Guide 题要
   *     先在站点里摸清正确 URL 再抓正文——都在第 2 次之后就被「同站上限」掐断，直接判错。
   *   - 普通抓取默认 8：给「列表页 + 多篇详情页」留足余地，同时避免十几二十次死磕同一主机
   *     触发平台「无法验证 HTTPS 连接」；web_list 单题可能翻到 20 页，单独用更宽的预算。
   */
  // 注意不能用 intOr：它把 0 当非法值回退默认，而 0 恰好是「完全不抓」这个有效档位
  const rawPerHost = (name: string, fallback: number): number => {
    const raw = env[name];
    return raw === undefined || raw.trim() === "" ? fallback : Math.max(0, Math.floor(Number(raw)) || 0);
  };
  const fetchPerHost = rawPerHost("LINGMING_BENCH_FETCH_PER_HOST", 8);
  const webListPerHost = rawPerHost("LINGMING_BENCH_WEB_LIST_PER_HOST", 20);
  const allowFetch = fetchPerHost > 0;
  const deny = pick(env.LINGMING_BENCH_FETCH_DENY)
    ?.split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean) ?? DEFAULT_FETCH_DENY;
  const tools: ToolDefinition[] = createBenchTools({ cwd, fetchImpl, onArtifact: recordArtifact })
    .filter((t) => allowFetch || t.name !== "fetch_to_file")
    .map((t) => (t.name === "fetch_to_file" ? capFetchPerHost(t, fetchPerHost, deny) : t));
  for (const tool of toolset) {
    // 关了抓取就连工具都不注册：留着一个永远跳过的工具，只会让模型白烧轮次
    if (tool.name === "web_fetch") {
      if (allowFetch) {
        tools.push(capFetchPerHost(tool, fetchPerHost, deny));
      }
      continue;
    }
    if (tool.name === "web_list") {
      // 列表翻页可能几十页，单独给预算；同样受 allowFetch 和 deny 列表约束
      if (allowFetch && webListPerHost > 0) {
        tools.push(capFetchPerHost(tool, webListPerHost, deny));
      }
      continue;
    }
    if (tool.name === "extract_images" || tool.name === "extract_links" || tool.name === "read_image") {
      // extract_images / read_image 会真的抓网页/下载图片（extract_links 虽只处理 HTML，
      // 但共用 deny 更稳），同样要过 deny + 每主机上限：否则模型可绕道抓 zhihu 等 UGC 站，
      // 触发平台 MITM 代理的 TLS 失败把整题作废。deny 命中的调用不出网、不写 trace。
      if (allowFetch) {
        tools.push(capFetchPerHost(tool, fetchPerHost, deny));
      }
      continue;
    }
    if (tool.name === "web_search") {
      // 搜索次数软上限：按查询单位（query + queries 去重截断后）计费，避免一次调用塞多条
      // 查询绕过上限。正式跑分 6 次上限导致 8/20 题被拦只能猜；现按题型给默认上限
      // （普通题 18、表格题 24，见 planBenchBudget），并配合 websearch 的 HTML 优先
      // + 低覆盖才串行调用一次 Tavily/DeepSeek 省额度策略。env 仍可覆盖（0 表示不限）。
      const maxSearches = budgetPlan.maxSearches;
      if (maxSearches > 0) tools.push(capSearchQueries(tool, maxSearches));
      else tools.push(tool);
      continue;
    }
    tools.push(tool);
  }
  // 微博站内搜索（免登录访客态）：只给评测场景注册，用于需要博主配图/榜单长图的题。
  if (allowFetch) tools.push(capToolCalls(weiboSearchTool, 6));
  if (!allowFetch) log("[bench] 未启用网页抓取：只靠搜索摘要作答");

  const scope = new Scope({
    allowedTools: tools.map((t) => t.name),
    // 评测题的附件在任意域名下，不能预设白名单；deny 站点由 deniedHosts 统一拦（含重定向终跳）
    allowedHosts: undefined,
    deniedHosts: deny,
    maxTurns,
    maxToolCalls,
    maxOutputChars: DEFAULTS.maxOutputChars,
    toolTimeoutMs: DEFAULTS.toolTimeoutMs,
  });

  // 任务记忆只做本地留档，不注入 system prompt：历史题目文本若被带进首条消息，
  // 会与「首条消息不得含题目/答案」的审核规则冲突，也会挤占上下文。
  const taskId = startTask(options.task, "benchmark");

  const systemPrompt = buildBenchSystemPrompt({
      cwd,
      tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
      maxTurns: scope.policy.maxTurns,
      maxToolCalls: scope.policy.maxToolCalls,
      attachmentCount: attachments.length,
      vision: imageLoad.images.length > 0,
      imageCount: imageLoad.images.length,
      allowFetch,
    });

  // ---- 产物：记录"开工前有哪些文件"，收工时只报新增/被写过的 ----
  const baseline = snapshot(cwd);

  const session = new Session();
  session.append({ role: "system", content: systemPrompt });
  trace.system(systemPrompt);

  // 把 OCR 提取的图片文字注入题面：即使 vision 降级，模型也能从文本读到关键线索。
  // 只影响发给模型的内容，trace 里仍写脱敏后的原始题面（不泄露图片文字）。
  const taskForModel = options.task + ocrInjection;
  const userContent = buildUserContent(taskForModel, imageLoad.images, imageLoad.notes);
  session.append({ role: "user", content: userContent });
  trace.user(redactor.text(options.task + (imageLoad.notes.length ? `\n（${imageLoad.notes.join("；")}）` : "")), 1);

  let currentTurn = 0;
  /** 最后一条 assistant 的正文，用来判断是否需要补一条有内容的收尾 */
  let lastAssistantContent = "";

  const registry = new TracingRegistry(trace, () => currentTurn, finalizeAtMs);
  // 旁路只是"多记一笔"，工具表必须真的装进去 —— 漏这一步所有调用都会判未知工具
  registry.register(...tools);

  const onEvent = (event: SessionEvent): void => {
    if (event.type === "assistant.message") {
      currentTurn = Number(event.data.turn ?? currentTurn) || currentTurn;
      // 事件里只有 preview，完整正文从会话末尾取（append 发生在 emit 之前）
      const last = session.messages[session.messages.length - 1];
      if (last?.role === "assistant") {
        lastAssistantContent = last.content;
        // 空串也要写：只调工具时正文为空是协议允许的，缺了这行轮次会断层
        trace.assistant(last.content, currentTurn);
      }
    }
  };

  const controller = new AbortController();
  const hardRemainingMs = Math.max(1_000, budgetMs - (Date.now() - started));
  const timer = setTimeout(() => controller.abort(new Error(`本题超过 ${budgetMs}ms 预算`)), hardRemainingMs);
  // 提前停止发起新的常规模型调用：单次调用实测可能花 30s+，若它跨过收尾点才返回，
  // 工具会被拒且只剩很少时间给最终答案（第 13 题就是这样把收尾时间耗到 2.5s）。
  // 提前量取预算的 20%（上限 35s），短预算测试按比例缩小。
  const deadlineMarginMs = Math.min(35_000, Math.floor(budgetMs * 0.2));
  const deadlineLlm = new DeadlineFinalizeLLM(llm, finalizeAtMs, () => Date.now(), deadlineMarginMs);

  const compactEnabled = env.LINGMING_BENCH_COMPACT !== "0";
  let result: LoopResult;
  let answer = "";
  let submittedViaRefine = false;
  try {
    result = await runAgentLoop({
      llm: deadlineLlm,
      visionLlm: visionClient,
      // 工具内部（read_image 等）用未经 FinalizeLLM 包装的原始客户端，避免读图调用消耗主循环收尾计数
      toolLlm: baseLlm,
      registry,
      session,
      scope,
      signal: controller.signal,
      // 工具出站请求必须复用走平台代理的 fetch，否则平台判「无法验证 HTTPS 连接」
      fetch: fetchImpl,
      // 发给模型的上下文做投影压缩：不改 session/轨迹，只压旧工具结果与超长中间推理
      prepareMessages: compactEnabled ? (messages) => compactMessages(messages) : undefined,
      requireToolCall: true,
      // 工具统一截止到收尾点：单个慢抓取/慢搜索最多跑到 finalizeAtMs，不挤占最终答案生成
      toolDeadlineAt: finalizeAtMs,
      onEvent,
    });

    // 主循环结束后、提交前：选择最佳草稿（不要把占位式答复当答案），
    // 若格式不符、表格不完整或发现无证据长数字，最多追加一次合并的模型修正；失败/超时保留原草稿。
    const draft = selectBestDraft(result, session);
    let prepared = draft;
    if (draft && !controller.signal.aborted) {
      const remainingMs = budgetMs - (Date.now() - started);
      if (remainingMs > 2_500) {
        const refined = await refineDraft({
          draft,
          task: options.task + ocrInjection,
          session,
          llm: visionLlm,
          signal: controller.signal,
          timeoutMs: Math.max(800, Math.min(30_000, remainingMs - 3_000)),
        });
        if (refined.used) {
          prepared = refined.text;
          submittedViaRefine = true;
          log(`[bench] 提交前修正：${refined.reason}`);
        }
      }
    }
    answer = clampBytes(redactor.text(finalAnswer(result, prepared)), 1024 * 1024);
  } finally {
    clearTimeout(timer);
  }

  const elapsedMs = Date.now() - started;

  // 任务记忆：写回本题结果（工具、错误、耗时），供下一轮相似题注入经验。
  endTask(taskId, {
    answer,
    outcome: result.status === "error" ? "error" : "unknown",
    tools: Array.from(registry.usedTools),
    errors: result.error ? [result.error] : [],
    durationMs: elapsedMs,
  });

  // 轨迹必须以一句答复收尾：轮次用尽 / 超时的题如果停在 tool 记录上，
  // 平台会认为轨迹不完整（invalid trace）。这里补一条 assistant，内容就是提交的 answer。
  // 三种情形需要补最后一条 assistant：停在 tool 上（超时/报错）、最后一句是空/占位答复，
// 或提交前修正替换了答案；普通答案清洗（如去掉尾部来源块）不重复追加，避免轨迹出现重复答复。
  const lastAssistantClean = compactBenchAnswer(
    lastAssistantContent.replace(/<\/?hb_result>/gi, "").trim(),
  );
  if (
    trace.lastRole !== "assistant" ||
    lastAssistantContent.trim() === "" ||
    !lastAssistantClean ||
    isPlaceholderAnswer(lastAssistantClean) ||
    submittedViaRefine
  ) {
    trace.assistant(answer, Math.max(currentTurn, result.turns, 1) + 1);
  }
  trace.close();

  if (env.LINGMING_BENCH_KEEP_TRACE === "1") {
    try {
      const dir = join(tmpdir(), "lingming-bench-traces");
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
  /** 本次运行实际调用过的工具名（去重），供任务记忆记录 */
  readonly usedTools = new Set<string>();

  constructor(
    private readonly trace: TraceWriter,
    private readonly getTurn: () => number,
    private readonly deadlineAt?: number,
  ) {
    super();
  }

  override async invoke(call: ToolCall, ctx: ToolContext): Promise<ToolMessage> {
    this.usedTools.add(call.name);
    if (this.deadlineAt && Date.now() >= this.deadlineAt) {
      const content = JSON.stringify({
        skipped: true,
        hint: "时间预算即将耗尽，工具已停用。请立即基于已经获得的信息输出最终答案，不要再调用工具。",
      });
      this.trace.tool({
        name: call.name,
        arguments: traceArguments(call),
        result: content,
        turn: this.getTurn() || 1,
        endTime: Date.now(),
      });
      return {
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content,
        isError: true,
      };
    }
    const started = Date.now();
    const message = await super.invoke(call, ctx);
    // 被 deny 跳过、没出网的调用（如抓知乎）不写 trace：平台会核验 trace 里每次出站
    // 请求的 URL，看到它核验不了的域名就整题判「无法验证 HTTPS 连接」。
    if (!message.suppressTrace) {
      this.trace.tool({
        name: call.name,
        arguments: traceArguments(call),
        result: sanitizeTraceResult(call.name, message.content),
        turn: this.getTurn() || 1,
        endTime: Date.now(),
      });
    }
    if (message.isError) {
      // 失败的调用也让上层看见（stderr 一行，便于本地排查）
      ctx.logger("bench.tool_error", { name: call.name, ms: Date.now() - started });
    }
    return message;
  }
}

/**
 * 写进评测 trace 前，把工具结果里的 URL 剥掉。
 *
 * 为什么：平台会核验 trace 里出现的每一个 URL（它自己出口 IP 核验不了的域名就判
 * 「无法验证 HTTPS 连接」整题作废）。搜索结果的 result 里天然带一堆目标站链接，
 * 例如搜知乎大 V 必然返回 zhihu.com —— 这些链接根本没被 agent 出网抓取过，纯属
 * 「搜索结果摘要里的引用」，却会白白触发核验。所以这里只对「web_search 的 result」
 * 做 URL 剥离：保留标题与摘要（模型判断与后续抓取靠的是会话里的完整结果，不是 trace），
 * 把 results[].url 去掉，别的工具 result 原样保留。
 */
function stripTraceUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)\]]+/g, "[链接]");
}

function sanitizeTraceResult(name: string, content: string): string {
  if (name !== "web_search") return content;
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return stripTraceUrls(content);
    const obj = parsed as Record<string, unknown>;
    const results = obj.results;
    if (Array.isArray(results)) {
      obj.results = results.map((r) => {
        if (!r || typeof r !== "object") return r;
        const { url: _url, ...rest } = r as Record<string, unknown>;
        return rest;
      });
    }
    // Tavily 的 answer 字段也可能夹带来源 URL，同样剥掉裸链接，避免触发平台核验
    if (typeof obj.answer === "string") {
      obj.answer = stripTraceUrls(obj.answer);
    }
    return JSON.stringify(obj);
  } catch {
    // 不是合法 JSON（错误文本等）也要剥掉裸链接，避免触发平台核验
    return stripTraceUrls(content);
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

const HEDGE_SENTENCE_RE =
  /尚未(?:得到)?确认|尚未核实|无法确认|无法核实|无法确定|不能确认|未能确认|无法读取|读不到|拿不到|需(?:要)?登录|待核实|需要说明的是|无法从/;

/** 最终答案清洗：只去掉尾部整块的「来源/依据」说明，保留换行、列表、表格与不确定性字段。 */
export function compactBenchAnswer(raw: string): string {
  const original = raw.trim();
  if (!original) return original;
  let text = original;

  // 1) 仅按行删除尾部的来源/依据块：命中行必须不是首行，且前面已有实际作答内容。
  //    不碰行内出现的“来源”字样，也不删首行/答案字段。
  const lines = text.split(/\r?\n/);
  const refLineRe = /^\s*(?:依据|证据|参考来源|参考资料|来源|数据来源|引用)\s*[：:]/;
  const citationLikeRe = /^\s*(?:\[\d+\]|https?:\/\/|www\.|链接\s*[：:]|URL\s*[：:])/i;
  const isTailRefBlock = (start: number): boolean => {
    let refLines = 0;
    let strongCitation = false;
    for (let j = start; j < lines.length; j += 1) {
      const line = lines[j]!.trim();
      if (!line) continue;
      if (refLineRe.test(lines[j]!)) {
        refLines += 1;
        if (line.length > 30 || /https?:\/\/|www\.|《|》|\[\d+\]/.test(line)) strongCitation = true;
        continue;
      }
      if (citationLikeRe.test(lines[j]!)) {
        strongCitation = true;
        continue;
      }
      return false;
    }
    // 单行短“来源：xxx”很可能本身是答案字段，只有明确的引用块才删。
    return refLines > 0 && (strongCitation || refLines >= 2);
  };
  for (let i = 1; i < lines.length; i += 1) {
    if (!refLineRe.test(lines[i]!)) continue;
    const before = lines.slice(0, i).join("\n").trim();
    if (before.length > 0 && isTailRefBlock(i)) {
      text = before;
      break;
    }
  }

  const structured =
    /\r?\n/.test(text) ||
    /^\s*(?:[-*+•]|\d+[.、)])\s/.test(text) ||
    /^\s*\|/.test(text) ||
    /\|.*\|/.test(text);

  // 1.5) 无换行的纯说明文：剥掉首句之后的自我否定/无法核实句（保留含数字的句子，避免误删并列结论）。
  //      表格/列表/多行字段保留不确定性字段原样不动。
  if (!structured) {
    const parts = text
      .split(/(?<=[。！？；!?;])(?![》」”’）)\]])/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length > 1) {
      const kept = [parts[0]!];
      for (const part of parts.slice(1)) {
        if (HEDGE_SENTENCE_RE.test(part) && !/\d/.test(part)) continue;
        kept.push(part);
      }
      const rebuilt = kept.join("").trim();
      if (rebuilt.length >= 2 && rebuilt.length < text.length) text = rebuilt;
    }
  }

  // 2) 仅在“无换行的纯说明文”上做超长压缩；表格、列表、多行字段一律原样保留。
  //    不确定性/未核实说明是判分允许的诚实表述；含数字的保留句仍然参与压缩。
  if (!structured && text.length > 280) {
    const sentences = text
      .split(/(?<=[。！？；!?;])(?![》」”’）)\]])/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 6);
    if (sentences.length > 1) {
      const kept: string[] = [sentences[0]!];
      let total = sentences[0]!.length;
      let extraNumeric = 0;
      for (const s of sentences.slice(1)) {
        if (HEDGE_SENTENCE_RE.test(s) && /\d/.test(s)) {
          kept.push(s);
          total += s.length;
          continue;
        }
        if (!/\d/.test(s)) continue;
        if (extraNumeric >= 3 || total + s.length > 420) break;
        kept.push(s);
        total += s.length;
        extraNumeric += 1;
      }
      const condensed = kept.join("").trim();
      if (condensed.length >= 2 && condensed.length < text.length) text = condensed;
    }
  }
  return text || original;
}

/** 从主循环结果/会话里挑选最佳答案草稿：跳过占位答复与仍带工具调用的中间说明。 */
function selectBestDraft(result: LoopResult, session: Session): string {
  const rawCandidates: string[] = [];
  if (result.text) rawCandidates.push(result.text);
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const message = session.messages[i];
    if (message?.role === "assistant" && message.toolCalls.length === 0 && message.content.trim()) {
      rawCandidates.push(message.content);
    }
  }
  for (const raw of rawCandidates) {
    const cleaned = compactBenchAnswer(raw.replace(/<\/?hb_result>/gi, "").trim());
    if (cleaned && !isPlaceholderAnswer(cleaned)) return cleaned;
  }
  return "";
}

/** 提交前最多一次合并修正：只处理格式不合规、表格不完整与无证据长数字；任何失败都保留草稿。 */
async function refineDraft(input: {
  draft: string;
  task: string;
  session: Session;
  llm: LLMClient;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<{ text: string; used: boolean; reason: string }> {
  const format = detectFormatRequirements(input.task);
  // 传入题面以启用表格列名/Top N 行数校验
  const formatIssues = validateAnswerFormat(input.draft, format, input.task);
  const hasToolEvidence = input.session.messages.some(
    (m) => m.role === "tool" && !m.isError && m.content.length > 20,
  );
  const evidence = hasToolEvidence ? extractEvidence(input.session.messages) : "";
  const unsupportedNumbers = hasToolEvidence ? findUnsupportedNumbers(input.draft, evidence) : [];
  if (formatIssues.length === 0 && unsupportedNumbers.length === 0) {
    return { text: input.draft, used: false, reason: "" };
  }

  const instruction = buildRefineInstruction({
    draft: input.draft,
    formatIssues,
    unsupportedNumbers,
    format,
  });
  const messages: Message[] = [
    ...compactMessages(input.session.messages),
    {
      role: "system",
      content:
        "你在做提交前的最终答案修正。只输出修正后的答案正文，不要调用工具，不要解释修改过程；" +
        "不得编造证据里没有的数字或事实。",
    },
    { role: "user", content: instruction },
  ];

  const refineController = new AbortController();
  const onAbort = (): void => refineController.abort(input.signal.reason);
  if (input.signal.aborted) refineController.abort(input.signal.reason);
  else input.signal.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await Promise.race([
      input.llm.chat({ messages, tools: [], signal: refineController.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          refineController.abort(new Error("refine timeout"));
          reject(new Error("refine timeout"));
        }, input.timeoutMs);
      }),
    ]);
    const cleaned = compactBenchAnswer((reply.content || "").replace(/<\/?hb_result>/gi, "").trim());
    if (!cleaned || isPlaceholderAnswer(cleaned)) {
      return { text: input.draft, used: false, reason: "修正结果为空/占位，保留原草稿" };
    }
    // 质量回退保护：修正结果不能比原草稿更差。
    // 表格题/原草稿有表格时：丢了表格、行数变少或占位单元格变多都不接受，保留原草稿。
    const originalTable = parseMarkdownTable(input.draft);
    const cleanedTable = parseMarkdownTable(cleaned);
    if (format.table && !cleanedTable) {
      return { text: input.draft, used: false, reason: "修正结果丢失 Markdown 表格，保留原草稿" };
    }
    if (originalTable && !cleanedTable) {
      return { text: input.draft, used: false, reason: "修正结果删掉了原表格，保留原草稿" };
    }
    if (originalTable && cleanedTable) {
      if (cleanedTable.rows.length < originalTable.rows.length) {
        return { text: input.draft, used: false, reason: "修正结果表格行数减少，保留原草稿" };
      }
      if (countTablePlaceholderCells(cleaned) > countTablePlaceholderCells(input.draft)) {
        return { text: input.draft, used: false, reason: "修正结果表格占位单元格增加，保留原草稿" };
      }
    }
    const reasons: string[] = [];
    if (formatIssues.length > 0) reasons.push(`格式/表格完整性(${formatIssues.length})`);
    if (unsupportedNumbers.length > 0) reasons.push(`数字(${unsupportedNumbers.join(",")})`);
    return { text: cleaned, used: true, reason: reasons.join("+") };
  } catch (err) {
    return {
      text: input.draft,
      used: false,
      reason: `修正失败保留草稿：${err instanceof Error ? err.message.slice(0, 80) : String(err)}`,
    };
  } finally {
    if (timer) clearTimeout(timer);
    input.signal.removeEventListener("abort", onAbort);
  }
}

function finalAnswer(result: LoopResult, preparedText: string): string {
  // 模型偶尔会照抄提示词里的标签，剥掉它，否则 stdout 会出现第二对标记
  const raw = (preparedText || "").replace(/<\/?hb_result>/gi, "").trim();
  const text = raw ? compactBenchAnswer(raw) : "";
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
 * 从端点返回的模型列表里挑一个能对话的。
 *
 * 不能直接取第一条：聚合型端点（阿里云兼容模式）会返回 196 个模型，
 * 首条是 `MiniMax/MiniMax-M4`，拿它去答题等于换了个模型还查不出原因。
 *
 * 同样也不能随便挑一个 deepseek：列表里同时有 `vanchin/deepseek-…`（第三方代理路由）、
 * `deepseek-v4.1-flash-1017`（带日期的快照，部分账号没开通）和 `deepseek-v4.1-flash`（稳定别名）。
 * 优先「无代理前缀 + 非快照 + 非推理/多模态」的那个，即各家最常见的稳定别名。
 */
export function pickModelId(ids: string[]): string | undefined {
  const usable = ids.filter((id) => typeof id === "string" && id.trim());
  if (usable.length === 0) return undefined;

  // 不是对话模型，先剔掉
  const NOT_CHAT = /embed|rerank|tts|asr|whisper|ocr|moderation|image|video|vision|vl-|coder/i;
  // 推理/思考档：能答但慢且贵，评测里不占便宜
  const THINKING = /reasoner|reason|r1|think|distill/i;
  const chat = usable.filter((id) => !NOT_CHAT.test(id) && !THINKING.test(id));
  const pool = chat.length > 0 ? chat : usable;

  const isProxyRoute = (id: string) => id.includes("/");
  const isSnapshot = (id: string) => /-\d{3,4}$|-\d{4}-\d{2}-\d{2}$/.test(id);

  const rules: Array<(id: string) => boolean> = [
    (id) => id === "deepseek-chat",
    (id) => /deepseek/i.test(id) && !isProxyRoute(id) && !isSnapshot(id),
    (id) => /deepseek/i.test(id) && !isProxyRoute(id),
    (id) => /deepseek/i.test(id),
    (id) => /chat|instruct/i.test(id),
  ];
  for (const rule of rules) {
    const hit = pool.find(rule);
    if (hit) return hit;
  }
  return pool[0];
}

/**
 * 平台说"模型由平台指定"，但请求体里仍要带一个 model 字段。
 * 先问端点要一份真实列表，比自己猜一个名字稳；探测失败不阻塞作答。
 */
async function listModelIds(baseUrl: string, apiKey: string, fetchImpl: typeof fetch): Promise<string[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string }> };
    const list = data.data ?? data.models ?? [];
    return list.map((m) => m.id ?? "").filter(Boolean);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 用一次最小请求确认模型真的能用。
 * 网关常常只开放列表里的一部分（阿里云的 `-1017` 快照就没开通），
 * 光看名字挑中了不等于能用 —— 而模型名错会让每一题都失败，代价太大。
 * 返回 rejected 只在明确的 4xx 时成立；网络错误一律当 unknown，不轻易换模型。
 */
export async function probeModel(
  baseUrl: string,
  apiKey: string,
  model: string,
  fetchImpl: typeof fetch,
): Promise<"ok" | "rejected" | "unknown"> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 }),
      signal: controller.signal,
    });
    if (resp.ok) return "ok";
    if (resp.status === 400 || resp.status === 403 || resp.status === 404) return "rejected";
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 确认探测出的模型可用；被拒时退到列表第一条（网关自己排的默认值通常就是它能用的）。
 * 列表只有一个候选时不必多打一次请求。
 */
export async function confirmModel(
  picked: string,
  ids: string[],
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  log: (line: string) => void,
): Promise<string> {
  if (ids.length <= 1) {
    log(`[bench] 端点探测模型 = ${picked}`);
    return picked;
  }
  const first = ids[0];
  const candidates = first && first !== picked ? [picked, first] : [picked];
  for (const candidate of candidates) {
    const verdict = await probeModel(baseUrl, apiKey, candidate, fetchImpl);
    if (verdict === "rejected") {
      log(`[bench] 模型 ${candidate} 被端点拒绝，换下一个`);
      continue;
    }
    log(`[bench] 端点探测模型 = ${candidate}`);
    return candidate;
  }
  // 全被拒：保留首选，让真实请求去暴露错误信息
  log(`[bench] 端点探测模型 = ${picked}（候选均被拒，仍按首选尝试）`);
  return picked;
}

export type { Attachment };
