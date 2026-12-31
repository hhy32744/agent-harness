/**
 * 轮次/时间预算的"最后通牒"。
 *
 * 实测踩过的坑：
 *   1) 带索引卡的题，模型第一轮就从图里认出了目标，却为了"再核实一下"一路抓页面抓到第 10 轮，
 *      最后连一句答复都没留下 —— 平台判的是答案，过程再勤奋也是 0 分。
 *   2) 收尾时直接把 tools 清空会触发网关的解析缺陷：DeepSeek 系模型仍按 DSML 语法输出工具调用
 *      （<｜DSML｜ calls> ...），但没有 tools schema 时网关不会把它转成 tool_calls，整段标记
 *      原样落进 content 当成最终答案提交。
 *   3) 收尾只靠 `toolChoice:"none"` 时，推理模型可能只写思考、content 为空，需要反复追问，
 *      表格题尤其容易拖到硬超时。收尾优先走一个只暴露 `submit_answer` 的原生工具（强制工具调用），
 *      让网关直接返回带 answer 字段的 tool_calls；网关不支持或返回异常时再退回旧协议。
 *
 * 收尾阶段每次模型请求的超时按剩余总预算动态计算（由下层传入），到点直接中止本次请求，
 * 把最后的时间留给上层输出结果块，确保在 Runner 的 180s 硬限制前交卷。不能再用固定的
 * 30s：复杂的多跳/枚举题在 submit_answer 强制结构化收尾时推理可能超过 30s，提前中止请求
 * 会让平台拿不到本次调用的结算用量并返回 409「Token 用量异常或尚未结算」，整题被拒重做。
 */
import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatRequest, LLMClient } from "../llm/types";
import type { AssistantMessage, Message, ToolCall } from "../types";
import type { ToolSpec } from "../tools/types";
import { newToolCallId } from "../types";

export interface FinalizeOptions {
  /** 预留几轮给"收尾作答"，默认 2：最后一轮用来重试空答复 */
  reserve?: number;
  /** 触发收尾时追加的指令 */
  instruction?: string;
  /** 模型仍想调工具时最多再追问几次，默认 2 */
  maxRetries?: number;
  /**
   * 收尾阶段单次模型请求超时（毫秒），默认 55000；可传函数按当前剩余总预算动态取值。
   * 到点直接中止本次请求，把剩余时间留给上层提交已有草稿。
   */
  callTimeoutMs?: number | (() => number);
  /** 是否优先使用 submit_answer 原生工具收尾；默认 true，测试/排障可显式关闭 */
  submitTool?: boolean;
}

export const TIME_FINALIZE_INSTRUCTION =
  "时间预算即将耗尽。现在停止所有检索和抓取，不要再调用任何工具；" +
  "直接基于你已经获得的信息回答最初的问题：第一行给结论，严格按题目要求的格式输出（例如完整 Markdown 表格的列名、顺序与全部行）。" +
  "表格的每个单元格都必须填写具体内容；没有查到的字段用最可能的具体值补齐，不要把“未核实/待核实/未知/未获取/无法确认”等占位词留在单元格里，可在表后用一句话说明不确定处。" +
  "绝不允许返回空答复或只写“无法确定”。";

const DEFAULT_INSTRUCTION =
  "轮次预算即将用尽。现在停止检索和抓取，不要再调用任何工具；" +
  "直接用你已经掌握的信息回答最初的问题：先给结论，再给必要的依据与不确定之处。" +
  "如果某个确切数字没查到，就给出最接近、最相关的数字并说明它的口径；表格题要给出完整表格，不要把占位词留在单元格里，绝不允许返回空答复或只写'无法确定'。";

const RETRY_NOTE =
  "工具已停用，你刚才的工具调用不会被执行。不要再输出任何工具调用语法，" +
  "现在直接用纯文本给出最终答案：第一句就是结论。";

/** 收尾专用：只暴露一个提交答案的工具，配合 tool_choice=required 拿到稳定结构化答案。 */
export const SUBMIT_ANSWER_TOOL: ToolSpec = {
  name: "submit_answer",
  description:
    "完成检索后，用这个工具提交最终答案。answer 字段只写最终答案正文，不要再包含检索过程、解释或工具调用标记；题目要求表格时必须给出完整表格。",
  parameters: {
    type: "object",
    properties: {
      answer: {
        type: "string",
        description: "直接面向用户的最终答案，严格遵守题目要求的格式，内容完整、简洁。",
      },
    },
    required: ["answer"],
    additionalProperties: false,
  },
};

const DEFAULT_CALL_TIMEOUT_MS = 55_000;
/** 剩余预算低于该值时不再发起新的收尾重试，避免请求被中止导致平台 409。 */
const MIN_RETRY_CALL_BUDGET_MS = 12_000;

/** 排障开关：仅记录结构信息（耗时/工具名/长度），不写答案正文。 */
function debugFinalize(event: Record<string, unknown>): void {
  if (process.env.LINGMING_FINALIZE_DEBUG !== "1") return;
  try {
    appendFileSync(join(tmpdir(), "lingming-finalize-debug.log"), `${new Date().toISOString()} ${JSON.stringify(event)}\n`, "utf8");
  } catch {
    /* 排障日志失败不影响作答 */
  }
}

/** 网关漏出来的 DSML 工具调用语法（<｜DSML｜ calls>...<｜DSML｜ invoke name="x">...） */
function parseDsml(content: string): { text: string; toolCalls: ToolCall[] } {
  if (!content.includes("DSML")) return { text: content, toolCalls: [] };
  const calls: ToolCall[] = [];
  const invRe = /<｜DSML｜\s*invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/｜DSML｜\s*invoke>/g;
  let m: RegExpExecArray | null;
  while ((m = invRe.exec(content)) !== null) {
    const args: Record<string, unknown> = {};
    const pRe = /<｜DSML｜\s*parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/｜DSML｜\s*parameter>/g;
    let p: RegExpExecArray | null;
    while ((p = pRe.exec(m[2]!)) !== null) {
      const raw = p[2]!.trim();
      const n = Number(raw);
      args[p[1]!] = raw === "true" ? true : raw === "false" ? false : raw !== "" && !Number.isNaN(n) ? n : raw;
    }
    calls.push({ id: newToolCallId(), name: m[1]!, args });
  }
  const text = content
    .replace(/<｜DSML｜\s*calls>[\s\S]*?(?:<\/｜DSML｜\s*calls>|$)/g, "")
    .replace(/<｜DSML｜[^>]*>[\s\S]*?(?:<\/｜DSML｜[^>]*>|$)/g, "")
    .trim();
  return { text, toolCalls: calls };
}

function extractSubmittedAnswer(reply: AssistantMessage): string | null {
  const call = reply.toolCalls.find((item) => item.name === SUBMIT_ANSWER_TOOL.name);
  if (!call) return null;
  const raw = call.args.answer;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  return raw.trim();
}

export class FinalizeLLM implements LLMClient {
  readonly name: string;
  private calls = 0;

  constructor(
    private readonly inner: LLMClient,
    private readonly maxTurns: number,
    private readonly opts: FinalizeOptions = {},
  ) {
    this.name = inner.name;
  }

  /** 第几次调用开始进入收尾（从 1 开始计数） */
  get finalizeAt(): number {
    // 轮次很少时不能把"预留"全吃掉：maxTurns=2 时至少让第一轮还能用工具
    const reserve = Math.min(this.opts.reserve ?? 2, Math.max(0, this.maxTurns - 1));
    return this.maxTurns - reserve + 1;
  }

  async chat(req: ChatRequest): Promise<AssistantMessage> {
    this.calls += 1;
    if (this.calls < this.finalizeAt) return this.inner.chat(req);
    return this.finalize(req, this.opts.instruction ?? DEFAULT_INSTRUCTION);
  }

  /** 时间预算耗尽时强制收尾，不受轮次计数影响。 */
  async finalizeNow(req: ChatRequest, instruction: string = TIME_FINALIZE_INSTRUCTION): Promise<AssistantMessage> {
    // 时间收尾最多追问一次（首轮 + 一次重试），且每次请求都有单次超时，避免拖过硬截止。
    return this.finalize(req, instruction, 1);
  }

  /**
   * 发一次收尾模型请求，并给本次请求单独套超时。
   * 外层的 abort 信号仍然生效；如果是本方法因超时主动中止，抛出带标记的错误让调用方停止追加请求。
   */
  private callTimeoutMs(): number {
    const configured = typeof this.opts.callTimeoutMs === "function" ? this.opts.callTimeoutMs() : this.opts.callTimeoutMs;
    return configured ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  private async callInner(
    req: ChatRequest,
    messages: Message[],
    tools: ToolSpec[],
    toolChoice: ChatRequest["toolChoice"],
  ): Promise<AssistantMessage> {
    const timeoutMs = this.callTimeoutMs();
    const outer = req.signal;
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onOuterAbort: (() => void) | undefined;
    // 不只依赖 inner 客户端响应 abort 信号：用 Promise.race 保证本方法自身也在 timeoutMs 内返回，
    // 防止某些客户端/网关忽略 signal 时把收尾阶段拖过硬截止。
    const abortPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = new Error(`收尾请求超过 ${timeoutMs}ms 被中止`);
        controller.abort(err);
        reject(err);
      }, Math.max(200, timeoutMs));
      onOuterAbort = (): void => {
        const err = outer?.reason instanceof Error ? outer.reason : new Error("任务已取消");
        controller.abort(err);
        reject(err);
      };
      if (outer?.aborted) onOuterAbort();
      else outer?.addEventListener("abort", onOuterAbort, { once: true });
    });
    try {
      return await Promise.race([
        this.inner.chat({
          ...req,
          messages,
          tools,
          ...(toolChoice ? { toolChoice } : {}),
          signal: controller.signal,
        }),
        abortPromise,
      ]);
    } catch (err) {
      if (timedOut) throw new Error(`收尾请求超过 ${timeoutMs}ms 被中止`);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (onOuterAbort) outer?.removeEventListener("abort", onOuterAbort);
    }
  }

  private async finalize(req: ChatRequest, instruction: string, maxRetriesOverride?: number): Promise<AssistantMessage> {
    const base: Message[] = [...req.messages, { role: "system", content: instruction }];
    const maxRetries = maxRetriesOverride ?? this.opts.maxRetries ?? 2;
    const startedAt = Date.now();
    const summary = (raw: AssistantMessage): Record<string, unknown> => ({
      contentLen: raw.content.length,
      toolCalls: raw.toolCalls.map((c) => c.name),
      answerArgLen: typeof raw.toolCalls.find((c) => c.name === SUBMIT_ANSWER_TOOL.name)?.args?.answer === "string"
        ? String(raw.toolCalls.find((c) => c.name === SUBMIT_ANSWER_TOOL.name)?.args?.answer).length
        : 0,
    });
    debugFinalize({ stage: "start", forcedTime: maxRetriesOverride !== undefined, budgetMs: this.callTimeoutMs(), maxRetries });
    let reply: AssistantMessage | undefined;

    // 1) 首选：只暴露 submit_answer 工具并强制调用，让模型把最终答案放进参数里。
    //    网关返回的普通文本（不支持/忽略 required）也接受，但必须经过 normalize，避免把 DSML 原文当答案。
    if (this.opts.submitTool !== false) {
      try {
        const raw = await this.callInner(req, base, [SUBMIT_ANSWER_TOOL], "required");
        const normalized = normalize(raw);
        const submitted = extractSubmittedAnswer(normalized);
        debugFinalize({ stage: "primary_ok", ms: Date.now() - startedAt, submitted: submitted !== null, raw: summary(raw) });
        if (submitted !== null) return { ...normalized, content: submitted, toolCalls: [] };
        if (normalized.toolCalls.length === 0 && normalized.content.trim() !== "") return normalized;
        reply = normalized;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        debugFinalize({ stage: "primary_err", ms: Date.now() - startedAt, msg });
        // 真正超时/外部取消就直接抛出，不再发第二轮把时间拖过 deadline；
        // 网关拒绝未知工具（HTTP 400 等快速失败）则退回旧的 toolChoice=none 协议。
        if (req.signal?.aborted || /收尾请求超过/.test(msg)) throw err;
        reply = undefined;
      }
    }

    if (!reply) {
      const remaining = this.callTimeoutMs();
      if (remaining < MIN_RETRY_CALL_BUDGET_MS) {
        debugFinalize({ stage: "fallback_skip", remaining });
        reply = { role: "assistant", content: "", toolCalls: [] };
      } else {
        debugFinalize({ stage: "fallback_start", remaining });
        reply = normalize(await this.callInner(req, base, req.tools, "none"));
        debugFinalize({ stage: "fallback_ok", ms: Date.now() - startedAt, raw: summary(reply) });
      }
    }

    // 2) 旧协议兜底：模型仍想调工具或只写思考时，回灌“工具已停用”再追问；
    //    submit_answer 返回其它工具调用也落到这里，按旧协议消化。
    for (let round = 0; round < maxRetries; round += 1) {
      if (reply.toolCalls.length === 0 && reply.content.trim() !== "") break;
      const remaining = this.callTimeoutMs();
      if (remaining < MIN_RETRY_CALL_BUDGET_MS) {
        // 剩余预算不够再跑一次完整请求：直接带着现有内容收尾。
        // 绝不能发起一个几秒后必被中止的请求——平台会因用量未结算 409 拒收整题。
        debugFinalize({ stage: "retry_skip", round, remaining, hadToolCalls: reply.toolCalls.length > 0 });
        break;
      }
      let retryMessages: Message[];
      if (reply.toolCalls.length > 0) {
        // 不真的执行工具：伪造一条「工具已停用」的工具结果，让模型回到纯文本作答
        const toolMsgs: Message[] = reply.toolCalls.map((c) => ({
          role: "tool" as const,
          toolCallId: c.id,
          name: c.name,
          content: "[收尾阶段] 工具已停用，不能再调用。请直接用已有信息给出最终答案。",
          isError: true,
        }));
        retryMessages = [
          ...base,
          { role: "assistant", content: reply.content, toolCalls: reply.toolCalls },
          ...toolMsgs,
          { role: "system", content: RETRY_NOTE },
        ];
      } else {
        // 上一轮只写了 reasoning、没有正文：不能把思考当答案，明确再要一次纯文本结论
        retryMessages = [
          ...base,
          { role: "assistant", content: reply.content || "（上一轮没有输出正文）", toolCalls: [] },
          {
            role: "system",
            content:
              "你上一轮只输出了思考过程，没有给出最终答案正文。现在停止思考，直接用题目所用的语言写出最终答案：第一句就是结论，不要复述过程。",
          },
        ];
      }
      reply = normalize(await this.callInner(req, retryMessages, req.tools, "none"));
      debugFinalize({ stage: "retry_ok", round, ms: Date.now() - startedAt, raw: summary(reply) });
    }

    if (reply.toolCalls.length > 0) {
      // 仍然只输出工具调用：丢弃 toolCalls，保留已经拿到的文本（哪怕只是「我再查一下」）交差
      return { ...reply, toolCalls: [], content: reply.content || "（未能在限定轮次内得出结论）" };
    }
    if (reply.content.trim() === "") {
      return { ...reply, content: "（未能在限定轮次内得出结论）" };
    }
    return reply;
  }
}

/** 到软截止时间后不再请求常规检索轮次，直接强制收尾。 */
export class DeadlineFinalizeLLM implements LLMClient {
  readonly name: string;

  constructor(
    private readonly inner: FinalizeLLM,
    private readonly deadlineAt: number,
    private readonly now: () => number = () => Date.now(),
    /**
     * 提前量：常规模型请求通常要 6~35s，临近截止前才发起会在收尾点之后才返回，
     * 导致工具被拒后只剩极短的收尾时间。剩余时间不足这个提前量时直接进入收尾。
     */
    private readonly marginMs = 0,
  ) {
    this.name = inner.name;
  }

  async chat(req: ChatRequest): Promise<AssistantMessage> {
    if (this.now() + this.marginMs >= this.deadlineAt) {
      return this.inner.finalizeNow(req, TIME_FINALIZE_INSTRUCTION);
    }
    return this.inner.chat(req);
  }
}

function normalize(reply: AssistantMessage): AssistantMessage {
  const parsed = parseDsml(reply.content);
  if (parsed.toolCalls.length === 0 && parsed.text === reply.content) return reply;
  return {
    ...reply,
    content: parsed.text,
    toolCalls: reply.toolCalls.length > 0 ? reply.toolCalls : parsed.toolCalls,
  };
}