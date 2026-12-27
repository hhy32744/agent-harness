/**
 * 题目带图时的多模态通道。
 *
 * websearch-bench 的第一题就是"看任务索引卡，找出发布方"——卡片上的线索
 * 只存在于像素里，纯文本 agent 无论搜多少次都只能瞎猜。所以附件里的图片
 * 必须直接交给模型看，而不是让模型去 fetch/read（读二进制只会拿到报错）。
 *
 * 三个现实约束决定了这里的设计：
 *   1) 不知道平台模型是否支持 vision —— 首轮带图试一次，被拒就退回纯文本；
 *   2) 网络抖动和"模型不认图"必须分开处理 —— 前者重试，后者才永久降级，
 *      否则一次超时会让后面所有轮次都看不到图；
 *   3) 图片 base64 很占 token（排名第二指标就是 token），但不重发又会让模型
 *      "忘图"——它第二轮起就看不到那张索引卡了。折中：小图每轮保留，
 *      超过 REATTACH_LIMIT_BYTES 的大图只在首轮发送。
 */
import type { ChatRequest, LLMClient } from "../llm/types";
import type { ContentPart, Message } from "../types";
import type { Attachment } from "./redact";

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;

/**
 * 超过这个体积的图片只在首轮发送。
 * 平台题目的附件普遍只有几十 KB（base64 后几百 token），每轮重发几乎无成本；
 * 真正的大图（扫描件、长截图）重发十轮会吃掉几万 token，才需要降级。
 */
export const REATTACH_LIMIT_BYTES = 3 * 1024 * 1024;

export interface LoadedImage {
  index: number;
  dataUrl: string;
  bytes: number;
  contentType: string;
}

export interface ImageLoadResult {
  images: LoadedImage[];
  /** 失败原因，会拼进用户消息，让模型知道"这张图没拿到"而不是假装看过 */
  notes: string[];
  /** 成功加载的图片总字节数，用于决定是否每轮重发 */
  bytes: number;
}

/** 下载附件图片并转成 data URL；任何一张失败都不影响其它张 */
export async function loadImages(
  attachments: readonly Attachment[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ImageLoadResult> {
  const images: LoadedImage[] = [];
  const notes: string[] = [];
  let total = 0;

  for (const attachment of attachments.filter((a) => a.kind === "image").slice(0, MAX_IMAGES)) {
    try {
      const resp = await fetchImpl(attachment.url, { signal, redirect: "follow" });
      if (!resp.ok) {
        notes.push(`附件 ${attachment.index} 下载失败（HTTP ${resp.status}）`);
        continue;
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength > MAX_IMAGE_BYTES) {
        notes.push(`附件 ${attachment.index} 过大（${buf.byteLength} 字节），未随消息发送`);
        continue;
      }
      if (total + buf.byteLength > MAX_TOTAL_BYTES) {
        notes.push(`附件 ${attachment.index} 超出单题图片总量上限，未随消息发送`);
        continue;
      }

      const contentType = (resp.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const guessed = contentType.startsWith("image/") ? contentType : guessImageType(attachment.url);
      if (!guessed) {
        notes.push(`附件 ${attachment.index} 不是图片（${contentType || "未知类型"}），请用工具下载后按文件处理`);
        continue;
      }

      total += buf.byteLength;
      images.push({
        index: attachment.index,
        bytes: buf.byteLength,
        contentType: guessed,
        dataUrl: `data:${guessed};base64,${buf.toString("base64")}`,
      });
    } catch (err) {
      notes.push(`附件 ${attachment.index} 下载失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { images, notes, bytes: total };
}

/** 组装 user 消息：有图就是多模态数组，没图仍是纯字符串 */
export function buildUserContent(
  task: string,
  images: readonly LoadedImage[],
  notes: readonly string[] = [],
): string | ContentPart[] {
  const suffix = notes.length > 0 ? `\n\n（附件处理说明：${notes.join("；")}）` : "";
  if (images.length === 0) return task + suffix;

  return [
    { type: "text", text: task + suffix },
    ...images.map(
      (img): ContentPart => ({
        type: "image_url",
        image_url: { url: img.dataUrl, detail: "high" },
      }),
    ),
  ];
}

export interface VisionLLMOptions {
  /** 每轮都随消息重发图片；false 时只有首轮带图（大图省 token） */
  keepEveryTurn?: boolean;
  /** 判定"模型不接受图片输入"时回调一次，便于上层记进 warnings */
  onFallback?: (reason: string) => void;
}

/**
 * 带 vision 兜底的 LLM 包装。
 *
 * - 首轮原样带图；若被 4xx 拒绝（多数是模型不支持 content 数组）→ 退回纯文本并永久降级；
 * - 若首轮是网络/5xx 抖动 → 带图重试一次，仍失败才降级 —— 不然一次超时会让整题失去视觉；
 * - 降级后会在 user 消息里补一句"图片无法查看"，免得模型照着系统提示假装看过。
 */
export class VisionLLM implements LLMClient {
  readonly name: string;
  private visionWorks: boolean | undefined;
  private sent = false;

  constructor(
    private readonly inner: LLMClient,
    private readonly hasImages: boolean,
    private readonly opts: VisionLLMOptions = {},
  ) {
    this.name = inner.name;
  }

  get visionAvailable(): boolean | undefined {
    return this.visionWorks;
  }

  async chat(req: ChatRequest) {
    if (!this.hasImages) return this.inner.chat(req);

    if (this.visionWorks === false) {
      return this.inner.chat(withVisionNote(downgrade(req)));
    }

    if (this.visionWorks === true) {
      return this.inner.chat(this.prepare(req));
    }

    const first = this.prepare(req);
    try {
      const reply = await this.inner.chat(first);
      this.visionWorks = true;
      this.sent = true;
      return reply;
    } catch (err) {
      if (!isVisionRejection(err)) {
        // 瞬时故障：图片本身没问题，带图再试一次
        try {
          const reply = await this.inner.chat(first);
          this.visionWorks = true;
          this.sent = true;
          return reply;
        } catch (retryErr) {
          if (!isVisionRejection(retryErr)) throw retryErr;
          err = retryErr;
        }
      }
      this.visionWorks = false;
      this.opts.onFallback?.(describeError(err));
      return this.inner.chat(withVisionNote(downgrade(req)));
    }
  }

  private prepare(req: ChatRequest): ChatRequest {
    if (this.opts.keepEveryTurn ?? true) return req;
    if (!this.sent) return req;
    return downgrade(req);
  }
}

/**
 * 一次 4xx 是否"因为图片"。
 * 只看状态码不够精确，但退化策略本身是安全的：真不支持的模型必然给 4xx。
 * 408/429 是明确的"稍后再试"，不能当成不支持。
 */
export function isVisionRejection(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = msg.match(/^LLM HTTP (\d{3})/);
  if (status) {
    const code = Number(status[1]);
    return code >= 400 && code < 500 && code !== 408 && code !== 429;
  }
  return /image_url|image input|vision|multimodal|content\[\d+\]/i.test(msg);
}

/** 把 user 消息里的图片块换成一句说明，其余消息原样保留 */
export function stripImages(req: ChatRequest): ChatRequest {
  return downgrade(req);
}

function downgrade(req: ChatRequest): ChatRequest {
  const messages = req.messages.map((m): Message => {
    if (m.role !== "user" || typeof m.content === "string") return m;
    const text = m.content
      .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    return { role: "user", content: `${text}\n（图片附件已在首轮随消息提供，此处不重复传输）` };
  });
  return { ...req, messages };
}

/** 降级后补一句"看不到图"，避免模型照着系统提示编造图中细节 */
function withVisionNote(req: ChatRequest): ChatRequest {
  const messages = req.messages.map((m): Message => {
    if (m.role !== "user" || typeof m.content !== "string") return m;
    if (m.content.includes("图片无法查看")) return m;
    return {
      role: "user",
      content: `${m.content}\n（注意：当前模型/网关不支持图片输入，图片无法查看；不要假设自己看过图片，需要图中信息时如实说明。）`,
    };
  });
  return { ...req, messages };
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
}

function guessImageType(url: string): string | undefined {
  const path = url.split("?")[0]!.toLowerCase();
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  return undefined;
}

/**
 * 图片题的关键线索（骰子数、索引号、决议编号、榜单文字）只存在于像素里。
 * 如果主循环的 vision 通道被网关降级，模型就看不到图、只能瞎猜——这正是
 * 图片题丢分的根因（UNESCO 题还因此编造了「编号 1714」）。
 *
 * 这里参照满分选手的 annotate() 思路：在题目解析阶段，用同一个模型对每张图
 * 做一次独立的 OCR 调用，把图里的文字提前提取出来注入题面。这样即使 vision
 * 降级，模型也能从文本里读到图上的关键信息，而不是靠搜索硬猜。
 *
 * 注意：OCR 调用必须复用走平台代理的 fetch（否则平台判「无法验证 HTTPS 连接」），
 * 所以这里不新建 client，而是直接拿上层已经建好的 baseLlm 来发一个纯文本 + 图的请求。
 */

/** 单张图的 OCR 结果 */
export interface OcrResult {
  index: number;
  text: string;
  ok: boolean;
  reason?: string;
}

/**
 * 对已加载的图片做 OCR，返回每张图的文字提取结果。
 * 任何一张失败都不影响其它张，也不影响主流程（OCR 只是增强，不是必需）。
 */
export interface OcrOptions {
  /** 所有图片共享的总超时，默认 25s（不超过题目剩余预算时由调用方再收紧） */
  timeoutMs?: number;
}

export async function ocrImages(
  images: readonly LoadedImage[],
  llm: LLMClient,
  opts: OcrOptions = {},
): Promise<OcrResult[]> {
  const results: OcrResult[] = [];
  const deadlineAt = Date.now() + Math.max(1, opts.timeoutMs ?? 25_000);
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i]!;
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      results.push({ index: img.index, text: "", ok: false, reason: "OCR 总超时，已跳过剩余图片" });
      continue;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("OCR 总超时")), remaining);
    try {
      const reply = await llm.chat({
        tools: [],
        signal: controller.signal,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  "请把这张图片里的所有文字、数字、编号、符号原样提取出来。只输出你看到的内容，不要解释、不要补充、不要猜测图里没有的东西。如果图里没有任何文字，就输出「（无文字）」。",
              },
              { type: "image_url", image_url: { url: img.dataUrl, detail: "high" } },
            ],
          },
        ],
      });
      const text = (reply.content ?? "").trim();
      results.push({ index: img.index, text, ok: text.length > 0, reason: text.length === 0 ? "空结果" : undefined });
    } catch (err) {
      results.push({
        index: img.index,
        text: "",
        ok: false,
        reason: err instanceof Error ? err.message.slice(0, 120) : String(err),
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}

/**
 * 把 OCR 结果拼成一段注入题面的补充文本。
 * 空结果 / 全部失败时返回空串，表示「没有额外文字可注入」。
 */
export function buildOcrInjection(results: readonly OcrResult[]): string {
  const ok = results.filter((r) => r.ok && r.text !== "（无文字）");
  if (ok.length === 0) return "";

  const lines = ok.map((r) => `附件 ${r.index} 图片文字：\n${r.text}`).join("\n\n");
  return `\n\n（以下是从题目图片中提取的文字，供参考，最终答案仍以题目要求为准）\n${lines}`;
}
