/**
 * 轮次预算的"最后通牒"。
 *
 * 实测踩过的坑：带索引卡的题，模型第一轮就从图里认出了目标（OSIRIS-REx、27th CGPM），
 * 却为了"再核实一下"一路抓页面抓到第 10 轮，最后连一句答复都没留下 ——
 * 平台判的是答案，过程再勤奋也是 0 分。
 *
 * 内核的 agent-loop 只在预算彻底耗尽后才给一次"不带工具作答"的机会，
 * 而那时上下文已经被十几页 HTML 塞满，模型经常直接返回空串。
 * 所以这里在还剩 ahead 轮时就把工具摘掉，并明确要求它现在作答：
 * 手里已经有线索的题能落地，没线索的题也至少留下一句可评分的答复。
 */
import type { ChatRequest, LLMClient } from "../llm/types";
import type { Message } from "../types";

export interface FinalizeOptions {
  /** 预留几轮给"收尾作答"，默认 2：最后一轮用来重试空答复 */
  reserve?: number;
  /** 触发收尾时追加的指令 */
  instruction?: string;
}

const DEFAULT_INSTRUCTION =
  "轮次预算即将用尽。现在停止检索和抓取，不要再调用任何工具；" +
  "直接用你已经掌握的信息回答最初的问题：先给结论，再给必要的依据与不确定之处。" +
  "如果某个确切数字没查到，就给出最接近、最相关的数字并说明它的口径（例如把研发开支当作与'开支'最接近的项），" +
  "绝不允许返回空答复或只写'无法确定'。";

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

  async chat(req: ChatRequest) {
    this.calls += 1;
    if (this.calls < this.finalizeAt) return this.inner.chat(req);

    // 摘掉工具不是"提示"，是硬约束：模型没有工具可调，就只能作答
    const messages: Message[] = [
      ...req.messages,
      { role: "system", content: this.opts.instruction ?? DEFAULT_INSTRUCTION },
    ];
    return this.inner.chat({ ...req, messages, tools: [] });
  }
}
