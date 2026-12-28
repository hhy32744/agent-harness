import type { AssistantMessage, Message } from "../types";
import type { ToolSpec } from "../tools/types";

/** 一次对话请求：消息流 + 当前可用工具 + 取消信号 */
export interface ChatRequest {
  messages: Message[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  /**
   * 覆盖单次请求的 max_tokens。缺省用客户端构造时的默认值。
   * read_image 这类「看图」请求需要更大的空间：推理模型读折线图时 reasoning
   * 会很长，默认 4096 常把 content 挤成空（finish_reason=length），
   * 显式给 8000 才能稳定吐出结论。
   */
  maxTokens?: number;
  /**
   * 工具选择策略。收尾阶段用 "none"：保留 tools schema（避免网关漏出 DSML），
   * 但明确禁止模型继续调用工具，保证一轮就给出正文答案。
   */
  toolChoice?: "auto" | "none" | "required";
}

/**
 * 模型侧唯一抽象。
 * core 不关心背后是 DeepSeek、OpenAI 还是脚本 mock，只要能吐 AssistantMessage。
 * 这样测试可以在零网络、零费用的条件下把 loop 全部路径跑一遍。
 */
export interface LLMClient {
  readonly name: string;
  chat(req: ChatRequest): Promise<AssistantMessage>;
}
