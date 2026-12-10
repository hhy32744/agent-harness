/**
 * 题目带图时的多模态通道。
 *
 * websearch-bench 的第一题就是"看任务索引卡，找出发布方"——卡片上的线索
 * 只存在于像素里，纯文本 agent 无论搜多少次都只能瞎猜。所以附件里的图片
 * 必须直接交给模型看，而不是让模型去 fetch/read（读二进制只会拿到报错）。
 *
 * 两个现实约束决定了这里的设计：
 *   1) 不知道平台模型是否支持 vision —— 所以第一轮带图试一次，报错就退回纯文本；
 *   2) 图片 base64 很大，每轮都重发会烧掉大量 token（排名第二指标就是 token），
 *      所以只在首轮发图，后续轮次用一句占位说明替代。
 */
import type { ChatRequest, LLMClient } from "../llm/types";
import type { ContentPart, Message } from "../types";
import type { Attachment } from "./redact";

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;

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

  return { images, notes };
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

/**
 * 带 vision 兜底的 LLM 包装。
 *
 * 首次调用原样带图；若调用失败（多数模型会以 400 明确拒绝 content 数组），
 * 就退回纯文本再发一次，并记住"本模型不支持图"，后续不再尝试。
 */
export class VisionLLM implements LLMClient {
  readonly name: string;
  private visionWorks: boolean | undefined;
  private imagesSent = false;

  constructor(
    private readonly inner: LLMClient,
    private readonly hasImages: boolean,
  ) {
    this.name = inner.name;
  }

  get visionAvailable(): boolean | undefined {
    return this.visionWorks;
  }

  async chat(req: ChatRequest) {
    if (!this.hasImages) return this.inner.chat(req);

    if (this.visionWorks === undefined) {
      try {
        const reply = await this.inner.chat(req);
        this.visionWorks = true;
        this.imagesSent = true;
        return reply;
      } catch {
        // 不确定是"模型不支持图"还是网络抖动：两种情况下退回纯文本都更安全
        this.visionWorks = false;
        return this.inner.chat(stripImages(req));
      }
    }

    // 已经在首轮发过图，后续不重复传输（图片 base64 很占 token）
    return this.inner.chat(stripImages(req));
  }
}

/** 把 user 消息里的图片块换成一句说明，其余消息原样保留 */
export function stripImages(req: ChatRequest): ChatRequest {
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

function guessImageType(url: string): string | undefined {
  const path = url.split("?")[0]!.toLowerCase();
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  return undefined;
}
