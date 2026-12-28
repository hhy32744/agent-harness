/**
 * 工具集装配：把"用哪些工具"从命令行参数 / 配置文件翻译成 ToolDefinition[]。
 *
 * 内核只认 ToolDefinition[]，不认识工具名。名字到实现的映射集中在这里，
 * CLI、示例、测试都从这里取，避免三处各写一份白名单。
 */
import type { ToolDefinition } from "./types";
import {
  createFetchUrlTool,
  createWebListTool,
  createWebReadTool,
  extractImagesTool,
  extractLinksTool,
  readImageTool,
  saveMarkdownTool,
} from "./builtin/web";
import { PageCache } from "./builtin/page-cache";
import { createWebSearchTool } from "./builtin/websearch";
import type { SearchProvider } from "./builtin/websearch";

/** 爬虫默认工具集：先搜、再抓、抽链接、提图片、读图、落盘 */
export const DEFAULT_TOOL_NAMES = [
  "web_search",
  "web_fetch",
  "extract_links",
  "extract_images",
  "read_image",
  "save_markdown",
] as const;

export interface ToolsetOptions {
  /** 覆盖搜索端点（默认取 LINGMING_SEARCH_ENDPOINT） */
  searchEndpoint?: string;
  /** 搜索后端；auto 表示按 query 语种自动选并逐级回退 */
  searchProvider?: SearchProvider | "auto";
  /** Tavily API key；显式传入时优先于环境变量 LINGMING_TAVILY_KEY */
  searchApiKey?: string;
  /** Tavily API key 池（多 key 额度用尽自动轮换）；显式传入时优先于单个 key 与环境变量 */
  searchApiKeys?: string[];
  /** Firecrawl API key（`fc-` 前缀）；显式传入时优先于环境变量 LINGMING_FIRECRAWL_KEY */
  searchFirecrawlKey?: string;
  /** DeepSeek 官方 tools 搜索接口 key（可选）；显式传入时优先于 LINGMING_DEEPSEEK_TOOLS_KEY */
  searchDeepseekKey?: string;
  /** 百度 Cookie；显式传入时优先于环境变量 LINGMING_BAIDU_COOKIE */
  searchBaiduCookie?: string;
  /** 便于测试注入 fetch */
  fetchImpl?: typeof fetch;
  /** 是否启用搜索缓存；未指定时沿用 createWebSearchTool 默认（生产开启、测试注入 fetch 时关闭） */
  searchCache?: boolean;
  /** 本题级网页缓存；web_fetch 与 web_read 共享 */
  pageCache?: PageCache;
  /** 抓取回退用的 Tavily key 池（显式传入时优先于环境变量） */
  fetchTavilyKeys?: string[];
  /** 抓取回退用的 DeepSeek 官方 tools key（可选） */
  fetchDeepseekKey?: string;
}

export function createToolset(names: readonly string[] = DEFAULT_TOOL_NAMES, options: ToolsetOptions = {}): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  const pageCache = options.pageCache ?? new PageCache();
  for (const name of names) {
    switch (name) {
      case "web_search":
        tools.push(
          createWebSearchTool({
            endpoint: options.searchEndpoint,
            provider: options.searchProvider,
            apiKey: options.searchApiKey,
            apiKeys: options.searchApiKeys,
            firecrawlKey: options.searchFirecrawlKey,
            deepseekKey: options.searchDeepseekKey,
            baiduCookie: options.searchBaiduCookie,
            fetchImpl: options.fetchImpl,
            cache: options.searchCache,
          }),
        );
        break;
      case "web_fetch":
        tools.push(
          createFetchUrlTool(pageCache, {
            tavilyKeys: options.fetchTavilyKeys,
            deepseekKey: options.fetchDeepseekKey,
          }),
        );
        break;
      case "web_read":
        tools.push(createWebReadTool(pageCache));
        break;
      case "web_list":
        tools.push(createWebListTool());
        break;
      case "extract_links":
        tools.push(extractLinksTool);
        break;
      case "extract_images":
        tools.push(extractImagesTool);
        break;
      case "read_image":
        tools.push(readImageTool);
        break;
      case "save_markdown":
        tools.push(saveMarkdownTool);
        break;
      default:
        throw new Error(`未知工具 ${name}；可选：${DEFAULT_TOOL_NAMES.join(", ")}`);
    }
  }
  return tools;
}
