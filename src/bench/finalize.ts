/**
 * 轮次预算的"最后通牒"。
 *
 * 实测踩过的坑：
 *   1) 带索引卡的题，模型第一轮就从图里认出了目标，却为了"再核实一下"一路抓页面抓到第 10 轮，
 *      最后连一句答复都没留下 —— 平台判的是答案，过程再勤奋也是 0 分。
 *   2) 收尾时直接把 tools 清空会触发网关的解析缺陷：DeepSeek 系模型仍按 DSML 语法输出工具调用
 *      （<｜DSML｜ calls> ...），但没有 tools schema 时网关不会把它转成 tool_calls，整段标记
 *      原样落进 content 当成最终答案提交。
 *
 * 因此收尾阶段保留 tools schema（保证网关能正常解析任何工具调用），当模型仍然试图调工具时，
 * 不真的执行，而是把伪造的「工具已停用」结果回灌给它并再问一次，直到它给出纯文本答案。
 */
import type { ChatRequest, LLMClient } from "../llm/types";
import type { AssistantMessage, Message, ToolCall } from "../types";
import { newToolCallId } from "../types";

export interface FinalizeOptions {
  /** 预留几轮给"收尾作答"，默认 2：最后一轮用来重试空答复 */
  reserve?: number;
  /** 触发收尾时追加的指令 */
  instruction?: string;
  /** 模型仍想调工具时最多再追问几次，默认 2 */
  maxRetries?: number;
}

export const TIME_FINALIZE_INSTRUCTION =
  "时间预算即将耗尽。现在停止所有检索和抓取，不要再调用任何工具；" +
  "直接基于你已经获得的信息回答最初的问题：第一行给结论，严格按题目要求的格式输出（例如表格列名与顺序）。" +
  "如果某个字段没查到，给出最接近、最相关的信息并注明不确定，绝不允许返回空答复或只写“无法确定”。";

const DEFAULT_INSTRUCTION =
  "轮次预算即将用尽。现在停止检索和抓取，不要再调用任何工具；" +
  "直接用你已经掌握的信息回答最初的问题：先给结论，再给必要的依据与不确定之处。" +
  "如果某个确切数字没查到，就给出最接近、最相关的数字并说明它的口径，绝不允许返回空答复或只写'无法确定'。";

const RETRY_NOTE =
  "工具已停用，你刚才的工具调用不会被执行。不要再输出任何工具调用语法，" +
  "现在直接用纯文本给出最终答案：第一句就是结论。";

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
    // 时间收尾只追问一次（最多两次模型调用）：单次推理调用可能要 35~50s，
    // 三次追问容易在 165s 硬预算边缘被中止，导致平台 409「Token 用量尚未结算」。
    return this.finalize(req, instruction, 1);
  }

  private async finalize(req: ChatRequest, instruction: string, maxRetriesOverride?: number): Promise<AssistantMessage> {
    const base: Message[] = [...req.messages, { role: "system", content: instruction }];
    const maxRetries = maxRetriesOverride ?? this.opts.maxRetries ?? 2;

    let reply = normalize(await this.inner.chat({ ...req, messages: base, toolChoice: "none" }));
    for (let round = 0; round < maxRetries; round += 1) {
      if (reply.toolCalls.length === 0 && reply.content.trim() !== "") break;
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
      reply = normalize(await this.inner.chat({ ...req, messages: retryMessages, toolChoice: "none" }));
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
  ) {
    this.name = inner.name;
  }

  async chat(req: ChatRequest): Promise<AssistantMessage> {
    if (this.now() >= this.deadlineAt) {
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