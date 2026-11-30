/**
 * 事件渲染：把 SessionEvent 变成人看的一行字。
 *
 * 单独一层的原因：同一个 session 既要给人看（CLI），也要给机器看（--json），
 * 还要给测试断言。渲染逻辑抽出来后，三处共用同一份事实，不各写一套。
 *
 * 两套渲染并存：
 *   - formatEvent / formatSummary —— 纯文本，供 prompt 模式、管道、--json 使用，永远无 ANSI；
 *   - formatEventColor / formatSummaryColor —— 交互模式（TTY）专用，带颜色和缩进分层。
 */
import type { SessionEvent } from "../session";
import type { LoopResult } from "../agent-loop";

const PREVIEW_MAX = 110;

/** 极简 ANSI 调色板：只在 TTY 上色，重定向时保持纯文本 */
export interface Palette {
  cyan(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
  red(s: string): string;
  gray(s: string): string;
  bold(s: string): string;
  dim(s: string): string;
}

export const PLAIN_PALETTE: Palette = {
  cyan: (s) => s,
  green: (s) => s,
  yellow: (s) => s,
  red: (s) => s,
  gray: (s) => s,
  bold: (s) => s,
  dim: (s) => s,
};

export const ANSI_PALETTE: Palette = {
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  gray: (s) => `\x1b[90m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
};

// ============ 纯文本版（默认，供 prompt / 管道 / --json） ============

export function formatEvent(event: SessionEvent): string | null {
  const turn = event.turn > 0 ? `第${event.turn}轮` : "";
  switch (event.type) {
    case "session.start":
      return `= 会话启动 agent=${String(event.data.agent)} llm=${String(event.data.llm)} tools=${(event.data.tools as string[]).length}`;
    case "user.message":
      return null; // 交互模式里用户自己知道刚输的什么
    case "assistant.message": {
      const calls = Number(event.data.toolCalls ?? 0);
      // 最终答复由调用方整段打印，这里只报"这一轮要调工具"的中间态，避免同一段话出现两次
      if (calls === 0) return null;
      const preview = String(event.data.preview ?? "").replace(/\s+/g, " ").slice(0, PREVIEW_MAX);
      return `· ${turn}助手：${preview || "（无文本）"}（发起 ${calls} 个工具调用）`;
    }
    case "tool.call": {
      const args = JSON.stringify(event.data.args ?? {});
      return `  -> ${String(event.data.name)} ${args.slice(0, 160)}`;
    }
    case "tool.result": {
      const bad = event.data.isError ? "失败" : "ok";
      return `  <- ${String(event.data.name)} ${bad}（${String(event.data.chars)} 字）`;
    }
    case "tool.note": {
      const detail = event.data.detail === undefined ? "" : ` ${JSON.stringify(event.data.detail).slice(0, 160)}`;
      return `    · ${String(event.data.event)}${detail}`;
    }
    case "turn.limit":
      return `  ! 预算用尽 ${JSON.stringify(event.data)}`;
    case "session.end":
      return `= 会话结束 status=${String(event.data.status)} 轮次=${String(event.data.turns ?? 0)} 工具=${String(event.data.toolCalls ?? 0)}`;
    case "error":
      return `x 错误：${String(event.data.message)}`;
    case "session.fork":
      return `= 分支会话 ${JSON.stringify(event.data)}`;
    case "tool.denied":
      return `  ! 工具被拒 ${String(event.data.reason ?? "")}`;
    default:
      return null;
  }
}

/** 一次任务的一行摘要，交互模式和 prompt 模式都用它收尾 */
export function formatSummary(result: LoopResult, elapsedMs: number): string {
  const { promptTokens, completionTokens, totalTokens } = result.usage;
  // 输入/输出单价不同，分开打印方便对照账单；未知时退回总数
  const usage =
    totalTokens > 0
      ? ` token=${totalTokens}（输入 ${promptTokens} / 输出 ${completionTokens}）`
      : "";
  return `-- ${result.status} | ${result.turns} 轮 | ${result.toolCalls} 次工具 | ${elapsedMs}ms${usage}`;
}

// ============ 彩色版（交互模式 TTY 专用） ============

/** 展示名映射：内核 web_search -> 课程里的 web-search，更贴近阅读习惯 */
function displayToolName(name: string): string {
  return name.replace(/_/g, "-");
}

/**
 * 彩色事件渲染：与纯文本版同一份事实，只换呈现。
 * 用缩进 + 符号 + 颜色区分层级：会话/轮次/工具调用/工具结果一目了然。
 */
export function formatEventColor(event: SessionEvent, p: Palette): string | null {
  switch (event.type) {
    case "session.start":
      return `${p.gray("━".repeat(64))}\n${p.bold("▶ 会话启动")}  ${p.gray(
        `agent=${String(event.data.agent)} · llm=${String(event.data.llm)} · tools=${(event.data.tools as string[]).length}`,
      )}`;
    case "user.message":
      return null; // 交互模式里用户自己知道刚输的什么
    case "assistant.message": {
      const calls = Number(event.data.toolCalls ?? 0);
      // 最终答复由调用方整段打印，这里只报"这一轮要调工具"的中间态
      if (calls === 0) return null;
      const preview = String(event.data.preview ?? "").replace(/\s+/g, " ").slice(0, PREVIEW_MAX);
      const turn = event.turn > 0 ? `第${event.turn}轮 ` : "";
      return `${p.cyan(`╭─ ${turn}助手思考`)}  ${p.gray(preview || "（直接发起工具调用）")}`;
    }
    case "tool.call": {
      const args = JSON.stringify(event.data.args ?? {});
      return `  ${p.green("●")} ${p.bold(displayToolName(String(event.data.name)))}  ${p.gray(args.slice(0, 120))}`;
    }
    case "tool.result": {
      const bad = event.data.isError;
      const badge = bad ? p.red("✗ 失败") : p.green("✓ 完成");
      return `    ${p.dim("└─")} ${badge}  ${p.gray(`(${String(event.data.chars)} 字`)}${p.gray(")")}`;
    }
    case "tool.note": {
      const detail = event.data.detail === undefined ? "" : ` ${JSON.stringify(event.data.detail).slice(0, 120)}`;
      return `      ${p.dim("·")} ${p.gray(String(event.data.event) + detail)}`;
    }
    case "turn.limit":
      return `  ${p.yellow("⚠ 预算用尽")}  ${p.gray(JSON.stringify(event.data))}`;
    case "session.end":
      return `${p.gray("━".repeat(64))}\n${p.bold("■ 会话结束")}  ${p.gray(
        `status=${String(event.data.status)} · 轮次=${String(event.data.turns ?? 0)} · 工具=${String(event.data.toolCalls ?? 0)}`,
      )}`;
    case "error":
      return `  ${p.red("✗ 错误")}  ${String(event.data.message)}`;
    case "session.fork":
      return `${p.gray("━".repeat(64))}\n${p.bold("⤴ 分支会话")}  ${p.gray(JSON.stringify(event.data))}`;
    case "tool.denied":
      return `  ${p.yellow("⚠ 工具被拒")}  ${p.gray(String(event.data.reason ?? ""))}`;
    default:
      return null;
  }
}

/** 彩色版摘要：分段上色，令牌/耗时用暗色弱化，状态用主色 */
export function formatSummaryColor(result: LoopResult, elapsedMs: number, p: Palette): string {
  const { promptTokens, completionTokens, totalTokens } = result.usage;
  const usage =
    totalTokens > 0
      ? ` · ${p.gray(`token ${totalTokens}（输入 ${promptTokens} / 输出 ${completionTokens}）`)}`
      : "";
  const status = result.status === "completed" ? p.green(result.status) : p.yellow(result.status);
  return `${p.gray("─".repeat(56))}\n${p.bold("◆ 本轮完成")}  ${status}  ${p.gray(
    `${result.turns} 轮 · ${result.toolCalls} 次工具 · ${elapsedMs}ms`,
  )}${usage}`;
}
