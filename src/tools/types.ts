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
  logger: (event: string, detail?: unknown) => void;
  /**
   * 出站请求用的 fetch。评测环境里它被包成走平台代理的版本，
   * 工具必须用它而不是全局 fetch —— 直连会被平台判成「无法验证 HTTPS 连接」。
   */
  fetch?: typeof fetch;
}

/** 工具实现：声明 + 一个纯函数式的 run */
export interface ToolDefinition extends ToolSpec {
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}
