/**
 * 轨迹写入器：平台按行校验，任何一行不合法都会导致本题 output_error。
 *
 * 所以这里不做"边跑边格式化"的聪明事，只保证四条：
 *   1) 每行是一个完整 JSON 对象（先序列化再写，绝不分片）；
 *   2) seq 从 0 连续，turn 由调用方给，time 统一在这里盖；
 *   3) UTF-8、无空行、无 BOM；
 *   4) 超过体积上限就停止追加 —— 宁可少记，也不要写出一个被截断的半行。
 *
 * tool 记录按平台规范：name / arguments（对象）/ result 全在同一条里，
 * 因此工具执行必须由 registry 那一层回报完整结果，不能只靠 session 的 preview。
 */
import { closeSync, openSync, writeSync } from "node:fs";
import type { Redactor } from "./redact";

export type TraceRole = "system" | "user" | "context" | "assistant" | "tool";

export interface TraceToolRecord {
  name: string;
  arguments: Record<string, unknown>;
  result: string;
  turn: number;
  /** 毫秒时间戳；平台允许附带 */
  endTime?: number;
}

/** 单文件 4 MiB 是平台上限，留一点余量给最后几行 */
const DEFAULT_MAX_BYTES = 3.8 * 1024 * 1024;

export class TraceWriter {
  private readonly path: string;
  private readonly redactor: Redactor;
  private readonly maxBytes: number;
  private fd: number;
  private seq = 0;
  private bytes = 0;
  private closed = false;
  /** 因为体积上限被丢弃的记录数，用来在日志里如实说明 */
  dropped = 0;

  constructor(filePath: string, redactor: Redactor, maxBytes = DEFAULT_MAX_BYTES) {
    this.path = filePath;
    this.redactor = redactor;
    this.maxBytes = maxBytes;
    this.fd = openSync(filePath, "w");
  }

  get filePath(): string {
    return this.path;
  }

  get count(): number {
    return this.seq;
  }

  /** 首轮前的系统提示用 turn 0 */
  system(content: string): void {
    this.push({ turn: 0, role: "system", content });
  }

  /** 用户提示词；平台示例里 turn 记 1 */
  user(content: string, turn = 1, source?: string): void {
    this.push({ turn, role: "user", content, ...(source ? { source } : {}) });
  }

  /** 仅调工具时正文可以是空串，这是协议允许的 */
  assistant(content: string, turn: number): void {
    this.push({ turn, role: "assistant", content });
  }

  /** 上下文补充（例如预算用尽的提示）；可带 source */
  context(content: string, turn: number, source?: string): void {
    this.push({ turn, role: "context", content, ...(source ? { source } : {}) });
  }

  tool(record: TraceToolRecord): void {
    this.push({
      turn: record.turn,
      role: "tool",
      name: record.name,
      arguments: this.redactor.value(record.arguments),
      result: this.redactor.text(record.result),
      ...(record.endTime !== undefined ? { end_time: record.endTime } : {}),
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } catch {
      // 关闭失败不影响已写入的内容，交给上层读文件时兜底
    }
  }

  private push(fields: { turn: number; role: TraceRole; content?: string } & Record<string, unknown>): void {
    if (this.closed) return;
    const record: Record<string, unknown> = {
      seq: this.seq,
      turn: fields.turn,
      time: Date.now(),
      role: fields.role,
      ...("content" in fields ? { content: this.redactor.text(fields.content ?? "") } : {}),
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.arguments !== undefined ? { arguments: fields.arguments } : {}),
      ...(fields.result !== undefined ? { result: fields.result } : {}),
      ...(fields.end_time !== undefined ? { end_time: fields.end_time } : {}),
      ...(fields.source !== undefined ? { source: fields.source } : {}),
    };

    // 单条记录本身也不能超限：极端情况下（一次工具结果几十万字符）截断正文
    const line = `${JSON.stringify(record)}\n`;
    const size = Buffer.byteLength(line, "utf8");
    if (this.bytes + size > this.maxBytes) {
      this.dropped += 1;
      return;
    }

    writeSync(this.fd, line, null, "utf8");
    this.bytes += size;
    this.seq += 1;
  }
}
