/**
 * 配置解析：把「命令行参数 + 环境变量 + 默认值」压成一份不可变的运行配置。
 *
 * 优先级：命令行 > 环境变量 > 内置默认。
 * 所有取默认值的地方都在这里，其它模块不许再各自读 process.env —— 否则
 * doctor 检查的和实际跑的对不上，是最难查的一类问题。
 */
import { Scope } from "../scope";
import { PresetManager, defaultPresetFile } from "../preset";
import { OpenAICompatibleClient } from "../llm/openai-client";
import type { LLMClient } from "../llm/types";
import type { ToolDefinition } from "../tools/types";
import { createToolset, DEFAULT_TOOL_NAMES } from "../tools/toolset";
import { normalizeProvider } from "../tools/builtin/websearch";
import type { SearchProvider } from "../tools/builtin/websearch";
import type { RunOptions } from "./args";

export interface CliConfig {
  apiKey?: string;
  baseUrl: string;
  model: string;
  maxTurns: number;
  maxToolCalls: number;
  maxOutputChars: number;
  toolTimeoutMs: number;
  /** 抓取主机白名单，空数组 = 不限制 */
  hosts: string[];
  tools: string[];
  role: string;
  /** 搜索端点；undefined 交给工具自己取环境变量/默认值 */
  searchEndpoint?: string;
  /** 搜索后端；auto = 按语种自动选并逐级回退 */
  searchProvider: SearchProvider | "auto";
  /** remote 子命令在远端执行的命令名 */
  remoteBin: string;
  /** 本次生效的预设（解析后的配置），没有则为 undefined */
  preset?: {
    id: string;
    name: string;
    role?: string;
    extraRules: string[];
  };
}

const DEFAULTS = {
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-chat",
  maxTurns: 4,
  maxToolCalls: 16,
  maxOutputChars: 6000,
  toolTimeoutMs: 15000,
  role: "网页检索与信息抽取助手",
  remoteBin: "lingming",
} as const;

/**
 * 阿里云灵积的 OpenAI 兼容模式：只需一个 key，端点与默认模型自动推导。
 * 默认选 DeepSeek 系列而非 qwen：用户要求模型用 DeepSeek 系列。
 *
 * 2026-11-30 实测（阿里云百炼兼容端点，同一 key）：
 *   - deepseek-v4.1-flash-1017：正确发起 tool_calls，返回含 reasoning_content，flash 档便宜
 *   - qwen3.6-flash：上一版默认，同样能正确 tool_calls，收敛快
 *   - qwen3.7-flash：连搜 8 轮不收敛，会磨蹭到超时，弃用
 * 故「只设 DASHSCOPE_API_KEY」时默认用 DeepSeek V4.1 flash。
 * 其它模型（qwen-plus / qwen4-max 等）可用 LINGMING_MODEL 或 --model 随时切回。
 */
const DASHSCOPE_DEFAULTS = {
  baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  model: "deepseek-v4.1-flash-1017",
} as const;

export function resolveConfig(options: RunOptions, env: NodeJS.ProcessEnv = process.env): CliConfig {
  const apiKey = pick(env.LINGMING_API_KEY, env.DEEPSEEK_API_KEY, env.DASHSCOPE_API_KEY);

  // 只有当密钥确实来自 DashScope（没有更高优先级的 key）时，才切换默认端点与模型。
  // 显式指定的 LINGMING_* / DEEPSEEK_* 以及命令行参数仍然优先，下面照常覆盖。
  const fromDashscope = apiKey !== undefined && pick(env.LINGMING_API_KEY, env.DEEPSEEK_API_KEY) === undefined;
  const defaultBaseUrl = fromDashscope ? DASHSCOPE_DEFAULTS.baseUrl : DEFAULTS.baseUrl;
  const defaultModel = fromDashscope ? DASHSCOPE_DEFAULTS.model : DEFAULTS.model;

  // 预设解析：显式 --preset > LINGMING_PRESET > 文件里激活的预设。
  // 预设只提供"默认值"，命令行显式参数（--tools/--role/--max-turns…）始终优先。
  const manager = PresetManager.loadSync(defaultPresetFile(env));
  const presetId = options.preset ?? pick(env.LINGMING_PRESET);
  const resolved = presetId ? manager.resolve({ id: presetId, universe: DEFAULT_TOOL_NAMES }) : manager.resolve({ universe: DEFAULT_TOOL_NAMES });
  const presetTools = resolved?.toolNames;
  const tools = (options.tools && options.tools.length > 0 ? options.tools : presetTools ?? [...DEFAULT_TOOL_NAMES]).map((t) => t.trim());

  const scopeFromPreset = resolved?.scope ?? {};
  return {
    apiKey,
    baseUrl: options.baseUrl ?? pick(env.LINGMING_BASE_URL, env.DEEPSEEK_BASE_URL) ?? defaultBaseUrl,
    model: options.model ?? pick(env.LINGMING_MODEL, env.DEEPSEEK_MODEL) ?? defaultModel,
    maxTurns: options.maxTurns ?? scopeFromPreset.maxTurns ?? DEFAULTS.maxTurns,
    maxToolCalls: options.maxToolCalls ?? scopeFromPreset.maxToolCalls ?? DEFAULTS.maxToolCalls,
    maxOutputChars: scopeFromPreset.maxOutputChars ?? DEFAULTS.maxOutputChars,
    toolTimeoutMs: scopeFromPreset.toolTimeoutMs ?? DEFAULTS.toolTimeoutMs,
    hosts: options.hosts,
    tools,
    role: options.role ?? resolved?.role ?? DEFAULTS.role,
    searchEndpoint: resolved?.searchEndpoint ?? pick(env.LINGMING_SEARCH_ENDPOINT),
    searchProvider: normalizeProvider(pick(env.LINGMING_SEARCH_PROVIDER)),
    remoteBin: pick(env.LINGMING_REMOTE_BIN) ?? DEFAULTS.remoteBin,
    preset: resolved ? { id: resolved.id, name: resolved.name, role: resolved.role, extraRules: resolved.extraRules } : undefined,
  };
}

function pick(...values: Array<string | undefined>): string | undefined {
  for (const v of values) {
    if (v !== undefined && v.trim() !== "") return v.trim();
  }
  return undefined;
}

/** 作用域：工具白名单 + 主机白名单 + 成本闸门，一次配齐 */
export function createScope(config: CliConfig): Scope {
  return new Scope({
    allowedTools: config.tools,
    allowedHosts: config.hosts.length > 0 ? config.hosts : undefined,
    maxTurns: config.maxTurns,
    maxToolCalls: config.maxToolCalls,
    maxOutputChars: config.maxOutputChars,
    toolTimeoutMs: config.toolTimeoutMs,
  });
}

export function createTools(config: CliConfig): ToolDefinition[] {
  return createToolset(config.tools, {
    searchEndpoint: config.searchEndpoint,
    searchProvider: config.searchProvider,
  });
}

/** 给 preset 子命令 / TUI 用：加载同一份预设文件，保证和 resolveConfig 看到的是同一份状态 */
export function loadPresetManager(env: NodeJS.ProcessEnv = process.env): PresetManager {
  return PresetManager.loadSync(defaultPresetFile(env));
}

/** 没有密钥就抛错：调用方负责转成可读提示，而不是发出一个注定 401 的请求 */
export function createLLM(config: CliConfig): LLMClient {
  if (!config.apiKey) {
    throw new MissingApiKeyError();
  }
  return new OpenAICompatibleClient({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
  });
}

export class MissingApiKeyError extends Error {
  constructor() {
    super("缺少模型密钥：请设置 LINGMING_API_KEY 或 DEEPSEEK_API_KEY");
    this.name = "MissingApiKeyError";
  }
}
