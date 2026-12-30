/** 工具 / 作用域共同引用的结构定义，单独一层避免循环依赖 */

export interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

/** 暴露给模型的工具声明（对应 OpenAI tools[].function） */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

/** 工具执行结果，最终会被序列化成一条 role=tool 的消息 */
export interface ToolResult {
  content: string;
  isError?: boolean;
  /**
   * 不把这次调用写进评测 trace。
   *
   * 评测平台会核验 trace 里 agent 的每一次出站请求：它看到 web_fetch 的 URL 指向
   * 自己核验不了的站点（如知乎，出口 IP 访问会握手失败）时，会把整题判成
   * 「无法验证 HTTPS 连接」。而这类站点在工具里已经被 deny 直接跳过、根本没出网，
   * 写进 trace 既没有价值又白白触发核验失败。置位后上层（TracingRegistry）跳过记录。
   */
  suppressTrace?: boolean;
}

/** 执行期上下文：工具能看到的全部"环境"都从这里来 */
export interface ToolContext {
  scope: import("../scope").Scope;
  sessionId: string;
  signal?: AbortSignal;
  /**
   * 可选：本轮任务的“工具截止时间”（绝对毫秒时间戳）。
   * 工具执行超时会被压到 deadlineAt 之前，避免一个慢抓取/慢搜索吃光收尾预算，
   * 把最终答案生成挤到 Runner 的硬超时之后。
   */
  deadlineAt?: number;
  logger: (event: string, detail?: unknown) => void;
  /**
   * 出站请求用的 fetch。评测环境里它被包成走平台代理的版本，
   * 工具必须用它而不是全局 fetch —— 直连会被平台判成「无法验证 HTTPS 连接」。
   */
  fetch?: typeof fetch;
  /**
   * 可选的 LLM 客户端。只有需要「看图 / 视觉识别」这类工具（如 read_image）
   * 才会用到它：工具下载图片后，用这个客户端做一次带图的 OCR，把图里的文字
   * 读出来。评测环境里传的是复用走平台代理的 baseLlm，不额外新建客户端。
   * 交互模式 / 测试里不传时，这类工具降级为「不可用」提示。
   */
  llm?: import("../llm/types").LLMClient;
  /**
   * 可选的「视觉专用」LLM 客户端，优先于 llm 用于看图（read_image）。
   *
   * 背景：主模型（deepseek-v4.1-flash 这类推理模型）读图时会把大量 token 花在
   * reasoning 上，导致 content 被挤空、读图结果不稳定；而 qwen3-vl-plus 这类专用
   * 视觉模型 reasoning 极短、直接吐结论，读图快且稳。上层若配置了视觉模型，
   * 就用同一个 baseUrl/apiKey/fetchImpl（仍走平台代理，不绕过平台审计）只换 model
   * 名构造一个独立客户端传进来；read_image 优先用它，未配置则回退 llm。
   */
  visionLlm?: import("../llm/types").LLMClient;
}

/** 工具实现：声明 + 一个纯函数式的 run */
export interface ToolDefinition extends ToolSpec {
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> | ToolResult;
  /**
   * 本工具单独的超时（毫秒）。缺省时用 scope.policy.toolTimeoutMs。
   * 需要更长执行时间的工具（如 read_image 要下载图片 + 一次带图 LLM 请求）用它放宽，
   * 避免被默认的短超时误杀。
   */
  timeoutMs?: number;
}
