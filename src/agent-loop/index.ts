/**
 * Agent Loop：整个 harness 的心脏，也是最"简单"的部分。
 *
 * 用伪代码说清楚它就这六行：
 *   while (轮次没超):
 *     assistant = llm(messages, tools)
 *     messages += assistant
 *     if (assistant.tool_calls 为空) return 最终答案
 *     for call of tool_calls:
 *       messages += 执行(call) 的结果
 *
 * 真正的工作量在"如果"后面的失败路径上：超时、非法参数、被 scope 拒绝、
 * 轮次/次数预算用尽、外部取消。这些路径都必须有确定的行为和可读的记录，
 * 否则 agent 在生产里只会表现成"偶发卡死"或"莫名空转"。
 */
import type { LLMClient } from "../llm/types";
import type { Scope } from "../scope";
import type { Session, SessionEvent } from "../session";
import type { ToolRegistry } from "../tools/registry";
import type { TokenUsage, Message } from "../types";
import { describeError } from "../types";

export type LoopStatus = "completed" | "max_turns" | "tool_budget" | "aborted" | "error";

export interface LoopResult {
  status: LoopStatus;
  /** 最终答复文本；非 completed 时可能是最后一次模型的中间说明 */
  text: string;
  turns: number;
  toolCalls: number;
  usage: TokenUsage;
  error?: string;
}

export interface LoopDeps {
  llm: LLMClient;
  registry: ToolRegistry;
  session: Session;
  scope: Scope;
  signal?: AbortSignal;
  /** 工具出站请求用的 fetch（评测环境里是走平台代理的版本）；不传则用全局 fetch */
  fetch?: typeof fetch;
  /** 可选：视觉专用客户端，透传给 read_image 这类「看图」工具；不传则回退 llm */
  visionLlm?: LLMClient;
  /**
   * 可选：透传给工具内部使用的 LLM（read_image 等）。与主循环的 llm 分开，
   * 避免主循环的包装层（FinalizeLLM 的调用计数）被工具内部的读图调用误触发。
   * 不传时回退 llm。
   */
  toolLlm?: LLMClient;
  /** 可选：发给模型前的消息视图预处理（如上下文压缩）；不得修改 session 原始轨迹 */
  prepareMessages?: (messages: Message[]) => Message[];
  /** 评测模式：禁止零工具直接作答，至少调用一次工具后才允许收尾 */
  requireToolCall?: boolean;
  /** 评测模式：工具调用统一截止时间（绝对毫秒时间戳），单个慢工具不会越过收尾点 */
  toolDeadlineAt?: number;
  /** 事件外抛，CLI 用来实时打印，测试用来断言 */
  onEvent?: (event: SessionEvent) => void;
}

const ZERO_USAGE: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

export async function runAgentLoop(deps: LoopDeps): Promise<LoopResult> {
  const { llm, visionLlm, toolLlm, registry, session, scope, signal, onEvent, fetch: toolFetch } = deps;
  const maxTurns = scope.policy.maxTurns;
  const maxToolCalls = scope.policy.maxToolCalls;

  let usage: TokenUsage = { ...ZERO_USAGE };
  let turns = 0;
  let toolCallsUsed = 0;
  let lastText = "";
  let emptyRetries = 0;
  let budgetHit = false;
  let toolEnforced = false;

  const emit = (type: Parameters<Session["record"]>[0], data: Record<string, unknown>, turn: number) => {
    const event = session.record(type, data, turn);
    onEvent?.(event);
    return event;
  };
  const modelView = (messages: Message[]): Message[] =>
    deps.prepareMessages ? deps.prepareMessages(messages) : messages;

  try {
    while (turns < maxTurns) {
      if (signal?.aborted) {
        emit("session.end", { status: "aborted", reason: "调用方取消" }, turns);
        return { status: "aborted", text: lastText, turns, toolCalls: toolCallsUsed, usage };
      }

      turns += 1;

      // 每轮都重新取 specs：工具集可以在运行中被上层调整
      const assistant = await llm.chat({
        messages: modelView([...session.messages]),
        tools: registry.specs(),
        signal,
      });
      usage = addUsage(usage, assistant.usage);

      // 模型有时只吐 reasoning、content 与 toolCalls 都为空（尤其推理模型撞到输出上限时）。
      // 绝不能把空回复当最终答案结束，也不能拿 reasoning 冒充答案；明确催它继续。
      if (assistant.toolCalls.length === 0 && assistant.content.trim() === "") {
        if (emptyRetries < 2 && turns < maxTurns) {
          emptyRetries += 1;
          session.append({
            role: "user",
            content:
              "你上一条回复只有思考过程，既没有正文也没有调用工具。请继续完成任务：需要资料就调用工具；如果信息已经够了，现在直接给出完整最终答复（第一句就是结论）。",
          });
          emit("tool.note", { event: "assistant.empty", detail: { retry: emptyRetries } }, turns);
          continue;
        }
        // 仍为空：别把空串当最终答案，跳到统一收尾再要一次正文
        break;
      }

      // 平台评分包含工具调用校验：不允许整题零工具、纯凭记忆直接作答。
      // 第一轮若模型直接给答案但一次工具都没调，先催它补一次检索核验再提交。
      if (
        deps.requireToolCall &&
        assistant.toolCalls.length === 0 &&
        toolCallsUsed === 0 &&
        !toolEnforced &&
        turns < maxTurns
      ) {
        const available = registry.specs().map((t) => t.name);
        if (available.length > 0) {
          toolEnforced = true;
          const webLike = available.filter((n) => n === "web_search" || n === "web_fetch" || n === "web_list").slice(0, 2);
          const example = webLike.length > 0 ? `（例如 ${webLike.join(" / ")}）` : `（可用工具：${available.slice(0, 3).join(" / ")}）`;
          session.append(assistant);
          session.append({
            role: "user",
            content: `在提交最终答复前，请先至少调用一次可用工具${example}检索核验上述答案；拿到工具结果后再重新输出完整的最终答复。`,
          });
          emit("tool.note", { event: "assistant.tool_required" }, turns);
          continue;
        }
      }

      session.append(assistant);
      if (assistant.content.trim() !== "") lastText = assistant.content;
      emit(
        "assistant.message",
        {
          turn: turns,
          chars: assistant.content.length,
          toolCalls: assistant.toolCalls.length,
          preview: assistant.content.slice(0, 120),
        },
        turns,
      );

      if (assistant.toolCalls.length === 0) {
        emit("session.end", { status: "completed", turns, toolCalls: toolCallsUsed }, turns);
        return { status: "completed", text: assistant.content || lastText, turns, toolCalls: toolCallsUsed, usage };
      }

      let executedThisTurn = 0;
      for (const call of assistant.toolCalls) {
        if (toolCallsUsed >= maxToolCalls) {
          budgetHit = true;
          break;
        }

        toolCallsUsed += 1;
        executedThisTurn += 1;
        emit("tool.call", { name: call.name, args: call.args, callId: call.id }, turns);

        const toolMessage = await registry.invoke(call, {
          scope,
          sessionId: session.id,
          signal,
          deadlineAt: deps.toolDeadlineAt,
          fetch: toolFetch,
          // 把 llm 也透传给工具：read_image 这类「看图」工具需要它做视觉 OCR。
          // 评测环境里就是同一个 baseLlm（走平台代理），不额外新建客户端。
          // 注意用未经 FinalizeLLM 包装的 toolLlm，否则工具内部调用会把收尾计数打乱。
          llm: toolLlm ?? llm,
          // 视觉专用客户端（若配置）：read_image 优先用它读图，避免主模型推理过长
          // 把 content 挤空。未配置时为 undefined，工具内部回退到 llm。
          visionLlm,
          logger: (event, detail) => {
            // 工具内部上报细粒度事件（抓取耗时、字节数等）
            emit("tool.note", { event, detail: detail as Record<string, unknown> }, turns);
          },
        });
        session.append(toolMessage);
        emit(
          "tool.result",
          {
            name: call.name,
            callId: call.id,
            isError: toolMessage.isError,
            chars: toolMessage.content.length,
            preview: toolMessage.content.slice(0, 160),
          },
          turns,
        );
      }

      if (budgetHit) {
        // 预算用尽：本轮及未执行的调用都回填「工具已停用」，再走统一收尾让模型给出正文。
        for (let j = executedThisTurn; j < assistant.toolCalls.length; j += 1) {
          const call = assistant.toolCalls[j]!;
          session.append({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: `[budget] 工具调用次数已达上限 ${maxToolCalls}，请直接用已有信息作答。`,
            isError: true,
          });
        }
        emit("turn.limit", { reason: "tool_budget", maxToolCalls }, turns);
        break;
      }
    }

    if (signal?.aborted) {
      emit("session.end", { status: "aborted", reason: "调用方取消" }, turns);
      return { status: "aborted", text: lastText, turns, toolCalls: toolCallsUsed, usage };
    }
    if (!budgetHit) emit("turn.limit", { reason: "max_turns", maxTurns }, turns);
    // 兜底：预算耗尽前给模型一次"不带工具、只用已有信息作答"的机会。
    // 否则它若一直在调工具，最后一轮的 content 是空串，用户只会看到"没有文本答复"。
    const finalMessages: Array<{ role: "system" | "user"; content: string }> = [
      {
        role: "system",
        content: budgetHit
          ? `工具调用次数已达上限 ${maxToolCalls}，工具已全部停用。请停止调用任何工具，直接用你已经搜到的信息，简洁地回答用户最初的问题。`
          : "工具预算已用尽。请停止调用任何工具，直接用你已经搜到的信息，简洁地回答用户最初的问题。",
      },
    ];
    let lastChance = await llm.chat({
      messages: [...modelView([...session.messages]), ...finalMessages],
      tools: [],
      signal,
    });
    usage = addUsage(usage, lastChance.usage);
    for (let retry = 0; retry < 2 && lastChance.content.trim() === "" && !signal?.aborted; retry += 1) {
      lastChance = await llm.chat({
        messages: [
          ...modelView([...session.messages]),
          ...finalMessages,
          { role: "assistant", content: "（上一轮没有输出正文）", toolCalls: [] },
          { role: "user", content: "现在直接输出最终答案正文，第一句就是结论，不要再只写思考过程。" },
        ],
        tools: [],
        signal,
      });
      usage = addUsage(usage, lastChance.usage);
    }
    session.append(lastChance);
    emit(
      "assistant.message",
      {
        turn: turns + 1,
        chars: lastChance.content.length,
        toolCalls: 0,
        preview: lastChance.content.slice(0, 120),
      },
      turns + 1,
    );
    const endStatus = budgetHit ? "tool_budget" : "max_turns";
    emit("session.end", { status: endStatus, turns, toolCalls: toolCallsUsed }, turns);
    return {
      status: endStatus,
      text: lastChance.content || lastText || "（未能在限定轮次内得出结论）",
      turns,
      toolCalls: toolCallsUsed,
      usage,
    };
  } catch (err) {
    // 硬超时/调用方取消是主动中止，不是任务失败：保留已有文本，标记为 aborted。
    if (signal?.aborted) {
      emit("session.end", { status: "aborted", reason: "调用方取消" }, turns);
      return { status: "aborted", text: lastText, turns, toolCalls: toolCallsUsed, usage };
    }
    const message = describeError(err);
    emit("error", { message }, turns);
    emit("session.end", { status: "error", turns }, turns);
    return { status: "error", text: lastText, turns, toolCalls: toolCallsUsed, usage, error: message };
  }
}

function addUsage(a: TokenUsage, b?: TokenUsage): TokenUsage {
  if (!b) return a;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}
