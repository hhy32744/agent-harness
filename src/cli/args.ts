/**
 * 命令行解析：纯函数，不碰 IO，方便直接单测。
 *
 * 支持的命令：
 *   lingming                              启动交互式聊天
 *   lingming prompt <任务文本>            启动一个非交互任务
 *   lingming read <url>                   直接调用 web_fetch 读一个页面（不需要模型 key）
 *   lingming doctor                       环境与配置检查
 *   lingming remote <host> --prompt <文本> 在远端起一个任务，跑完把结果带回来
 */

export class UsageError extends Error {
  readonly hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = "UsageError";
    this.hint = hint;
  }
}

/** 各子命令共享的运行参数 */
export interface RunOptions {
  model?: string;
  baseUrl?: string;
  /** 抓取主机白名单；空数组表示不限制 */
  hosts: string[];
  /** 覆盖工具集，例如 "web_search,web_fetch" */
  tools?: string[];
  maxTurns?: number;
  maxToolCalls?: number;
  role?: string;
  /** 选择预设（覆盖 active）；预设控制人设/工具策略/边界 */
  preset?: string;
  /** 机器可读输出 */
  json: boolean;
  quiet: boolean;
}

export type PresetAction =
  | { action: "list" }
  | { action: "use" | "on" | "off"; id: string }
  | { action: "export" }
  | { action: "import"; file: string };

export type MemoryAction =
  | { action: "list" }
  | { action: "mark-wrong"; question: string; lesson: string }
  | { action: "mark-correct"; question: string };

export type Command =
  | { kind: "chat"; options: RunOptions }
  | { kind: "tui"; options: RunOptions }
  | {
      kind: "prompt";
      task: string;
      options: RunOptions;
      /** 评测模式：带上平台给的端点与临时凭据，跑完输出 hb_result 并退出 */
      bench?: { baseUrl: string; key: string };
    }
  | { kind: "read"; url: string; raw: boolean; full: boolean; maxBytes?: number; options: RunOptions }
  | { kind: "doctor"; json: boolean; strict: boolean; options: RunOptions }
  | { kind: "remote"; host: string; prompt?: string; options: RunOptions }
  | { kind: "preset"; operation: PresetAction; options: RunOptions }
  | { kind: "memory"; operation: MemoryAction; options: RunOptions }
  | { kind: "memory-help" }
  | { kind: "help" }
  | { kind: "version" };

const VERSION = "0.1.0";

export function version(): string {
  return VERSION;
}

/** 需要取值的开关；其余 `--xxx` 一律当布尔开关 */
const VALUE_FLAGS = new Set([
  "model",
  "base-url",
  // 平台契约里的写法是 --baseurl（没有连字符），两种都收
  "baseurl",
  "key",
  "allow-host",
  "tools",
  "max-turns",
  "max-tool-calls",
  "max-bytes",
  "role",
  "preset",
  "prompt",
  "file",
  "question",
  "lesson",
]);

interface FlagBag {
  positionals: string[];
  flags: Map<string, string | true>;
}

function readFlags(argv: readonly string[]): FlagBag {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;

    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "-h") {
      flags.set("help", true);
      continue;
    }
    if (token === "-v" || token === "-V") {
      flags.set("version", true);
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const body = token.slice(2);
    const eq = body.indexOf("=");
    const name = eq === -1 ? body : body.slice(0, eq);
    if (name === "") throw new UsageError(`非法参数 ${token}`);

    if (eq !== -1) {
      if (!VALUE_FLAGS.has(name)) throw new UsageError(`参数 --${name} 不接受取值`);
      flags.set(name, body.slice(eq + 1));
      continue;
    }

    if (VALUE_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`参数 --${name} 缺少取值`, `例如 --${name}=<值>`);
      }
      flags.set(name, value);
      i += 1;
      continue;
    }

    const known = ["json", "quiet", "strict", "help", "version", "follow", "raw", "full"];
    if (!known.includes(name)) throw new UsageError(`未知参数 --${name}`, "运行 lingming help 查看全部参数");
    flags.set(name, true);
  }

  return { positionals, flags };
}

function str(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  if (v === undefined || v === true) return undefined;
  return v.trim() === "" ? undefined : v.trim();
}

function bool(flags: Map<string, string | true>, name: string): boolean {
  return flags.get(name) === true;
}

function int(flags: Map<string, string | true>, name: string): number | undefined {
  const raw = str(flags, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--${name} 必须是正整数，收到 ${raw}`);
  return n;
}

/** `--allow-host a.com,https://b.com/x` → ["a.com", "b.com"] */
export function parseHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/[,，\s]+/)) {
    const item = part.trim();
    if (!item) continue;
    out.push(toHost(item));
  }
  return [...new Set(out)];
}

function toHost(input: string): string {
  // 用户可能直接粘贴整条 URL，这里只取主机名；`*.a.com` 这类通配保持原样
  if (input.includes("://")) {
    try {
      return new URL(input).hostname.toLowerCase();
    } catch {
      return input.toLowerCase();
    }
  }
  const slash = input.indexOf("/");
  return (slash === -1 ? input : input.slice(0, slash)).toLowerCase();
}

function readOptions(flags: Map<string, string | true>): RunOptions {
  const tools = str(flags, "tools");
  return {
    model: str(flags, "model"),
    baseUrl: str(flags, "base-url"),
    hosts: parseHosts(str(flags, "allow-host")),
    tools: tools ? tools.split(/[,，\s]+/).filter(Boolean) : undefined,
    maxTurns: int(flags, "max-turns"),
    maxToolCalls: int(flags, "max-tool-calls"),
    role: str(flags, "role"),
    preset: str(flags, "preset"),
    json: bool(flags, "json"),
    quiet: bool(flags, "quiet"),
  };
}

export function parseArgv(argv: readonly string[]): Command {
  const { positionals, flags } = readFlags(argv);

  if (bool(flags, "help") && positionals.length === 0) return { kind: "help" };
  if (bool(flags, "version")) return { kind: "version" };

  const options = readOptions(flags);
  const [head, ...rest] = positionals;

  if (head === undefined) return { kind: "chat", options };

  switch (head) {
    case "chat":
    case "repl":
      if (rest.length > 0) throw new UsageError(`chat 不接受位置参数：${rest.join(" ")}`, "要跑一次任务请用 lingming prompt <文本>");
      return { kind: "chat", options };

    case "tui":
      if (rest.length > 0) throw new UsageError(`tui 不接受位置参数：${rest.join(" ")}`);
      return { kind: "tui", options };

    case "preset": {
      const [verb, arg] = rest;
      let operation: PresetAction;
      switch (verb) {
        case undefined:
        case "list":
        case "ls":
          operation = { action: "list" };
          break;
        case "use":
          if (!arg) throw new UsageError("preset use 需要预设 id", "例如 lingming preset use builtin:search-only");
          operation = { action: "use", id: arg };
          break;
        case "on":
        case "enable":
          if (!arg) throw new UsageError("preset on 需要预设 id");
          operation = { action: "on", id: arg };
          break;
        case "off":
        case "disable":
          if (!arg) throw new UsageError("preset off 需要预设 id");
          operation = { action: "off", id: arg };
          break;
        case "export":
          operation = { action: "export" };
          break;
        case "import": {
          const file = arg ?? str(flags, "file");
          if (!file) throw new UsageError("preset import 需要文件路径", "例如 lingming preset import presets.json --file ./list.json");
          operation = { action: "import", file };
          break;
        }
        default:
          throw new UsageError(`未知预设操作 ${verb}`, "可用：list / use / on / off / export / import");
      }
      return { kind: "preset", operation, options };
    }

    case "prompt": {
      const task = rest.join(" ").trim();
      if (!task) throw new UsageError("prompt 需要任务文本", '例如 lingming prompt "抓取 example.com 首页并总结"');

      // 评测模式：--key 存在，或用了平台契约里的 --baseurl（无连字符）就算。
      // 单独用 --base-url 仍是普通模式，不会误触发。
      const benchKey = str(flags, "key");
      const benchUrl = str(flags, "baseurl") ?? str(flags, "base-url");
      if (benchKey !== undefined || str(flags, "baseurl") !== undefined) {
        if (!benchUrl) {
          throw new UsageError("评测模式缺少模型地址", '例如 lingming --baseurl "https://.../v1" --key "..." prompt "..."');
        }
        if (!benchKey) {
          throw new UsageError("评测模式缺少临时凭据", '例如 lingming --baseurl "https://.../v1" --key "..." prompt "..."');
        }
        return { kind: "prompt", task, options, bench: { baseUrl: benchUrl, key: benchKey } };
      }
      return { kind: "prompt", task, options };
    }

    case "read": {
      const url = rest[0];
      if (!url) throw new UsageError("read 需要一个 URL", "例如 lingming read https://example.com/");
      if (rest.length > 1) throw new UsageError(`read 只接受一个 URL，多余的：${rest.slice(1).join(" ")}`);
      return {
        kind: "read",
        url,
        raw: bool(flags, "raw"),
        full: bool(flags, "full"),
        maxBytes: int(flags, "max-bytes"),
        options,
      };
    }

    case "doctor":
      if (rest.length > 0) throw new UsageError(`doctor 不接受位置参数：${rest.join(" ")}`);
      return { kind: "doctor", json: bool(flags, "json"), strict: bool(flags, "strict"), options };

    case "memory": {
      // `lingming memory --help` 或 `lingming memory help`：显式展示 memory 专用帮助
      if (bool(flags, "help") || rest[0] === "help") return { kind: "memory-help" };
      const [verb] = rest;
      let operation: MemoryAction;
      switch (verb) {
        case undefined:
        case "list":
        case "ls":
          operation = { action: "list" };
          break;
        case "mark-wrong":
        case "wrong": {
          const question = str(flags, "question") ?? rest.slice(1).join(" ").trim();
          if (!question) {
            throw new UsageError(
              "memory mark-wrong 需要题目文本",
              '例如 lingming memory mark-wrong --question "喝大水 练薄肌 睡大觉 最早提出者" --lesson "别被薄肌教父带偏，首倡者是孙浩然"',
            );
          }
          const lesson = str(flags, "lesson") ?? "";
          if (!lesson) {
            throw new UsageError("memory mark-wrong 需要 --lesson 经验文本", '例如 --lesson "首倡者是孙浩然（大一学生），不是邵艾伦"');
          }
          operation = { action: "mark-wrong", question, lesson };
          break;
        }
        case "mark-correct":
        case "correct": {
          const question = str(flags, "question") ?? rest.slice(1).join(" ").trim();
          if (!question) {
            throw new UsageError("memory mark-correct 需要题目文本", '例如 lingming memory mark-correct --question "喝大水 练薄肌 睡大觉 最早提出者"');
          }
          operation = { action: "mark-correct", question };
          break;
        }
        default:
          throw new UsageError(`未知记忆操作 ${verb}`, "可用：list / mark-wrong / mark-correct");
      }
      return { kind: "memory", operation, options };
    }

    case "remote": {
      const host = rest[0];
      if (!host) throw new UsageError("remote 需要目标主机", "例如 lingming remote 4090 --prompt \"检查 GPU 占用\"");
      if (rest.length > 1) throw new UsageError(`remote 只接受一个主机名，多余的：${rest.slice(1).join(" ")}`);
      return { kind: "remote", host, prompt: str(flags, "prompt"), options };
    }

    case "help":
      return { kind: "help" };

    case "version":
      return { kind: "version" };

    default:
      throw new UsageError(`未知子命令 ${head}`, "可用：lingming / lingming tui / lingming preset / lingming prompt / lingming read / lingming doctor / lingming remote / lingming memory");
  }
}

export const HELP_TEXT = `lingming —— 由大模型驱动的网页爬取 agent

用法：
  lingming                                  启动交互式聊天（多轮，同一会话保留上下文）
  lingming tui                              终端界面（banner / 工具时间线 / 状态栏 / 会话落盘）
  lingming preset [list|use <id>|on <id>|off <id>|export|import <file>]  管理智能体预设
  lingming prompt "<任务文本>"               启动一个非交互任务，跑完打印结果
  lingming --baseurl <地址> --key <凭据> prompt "<任务文本>"
                                          评测模式：跑完一道题，输出 <hb_result> JSON 后退出
  lingming read <url>                       直接读一个网页并打印正文（不调用模型，不需要 key）
  lingming doctor                           检查 Node / 密钥 / 模型端点 / 目录 / 工具 / SSH
  lingming remote <host> [--prompt "<文本>"] 在远端执行任务（走 ssh，不带 --prompt 则开远端交互）
  lingming memory [list|mark-wrong|mark-correct]  查看/维护任务记忆（跨轮错题经验）

read 专用参数：
  --raw                   打印原始 HTML，不做正文提取
  --full                  不截断正文（默认只显示前 4000 字符）
  --max-bytes <n>         最多读多少字节，默认 262144，上限 524288

评测（headless）参数：
  --baseurl <url>         模型服务地址，请求发往 <url>/chat/completions
  --key <凭据>            临时凭据，走 Authorization: Bearer；不会出现在任何输出里
                          与 prompt 一起使用时进入评测模式：工作目录内跑完一题，
                          写出 trace.jsonl，并在 stdout 输出 <hb_result> 结果块

memory 专用参数（维护跨轮错题经验）：
  --question "<题目文本>"  要标记的题目（也可作为位置参数跟在操作后）
  --lesson "<经验文本>"    mark-wrong 时写的一条可复用经验，供下一轮相似题注入

通用参数：
  --model <name>          模型名，默认取 LINGMING_MODEL / DEEPSEEK_MODEL，再退到 deepseek-chat
                          （只设 DASHSCOPE_API_KEY 时默认 DeepSeek 系列 deepseek-v4.1-flash-1017）
  --base-url <url>        OpenAI 兼容端点，默认 https://api.deepseek.com
                          （只设 DASHSCOPE_API_KEY 时默认阿里云兼容端点）
  --allow-host <hosts>    抓取主机白名单，逗号分隔，支持 *.example.com；不填则不限
  --tools <names>         限定可用工具，默认 web_search,web_fetch,extract_links,extract_images,save_markdown
  --preset <id>           选择预设（人设/工具策略/边界），如 builtin:search-only
  --max-turns <n>         agent 最大轮次，默认 4
  --max-tool-calls <n>    单次任务最大工具调用次数，默认 16
  --json                  输出机器可读 JSON（prompt / read / doctor）
  --quiet                 只打印最终结果，不打印过程事件
  -h, --help              显示本帮助
  -v, --version           显示版本

环境变量：
  LINGMING_API_KEY / DEEPSEEK_API_KEY / DASHSCOPE_API_KEY
                                  模型密钥，按此顺序取第一个；阿里云只需这一个变量
  LINGMING_BASE_URL / LINGMING_MODEL        端点与模型
  LINGMING_SEARCH_PROVIDER             web_search 后端：auto/so(360)/bing/baidu/duckduckgo/tavily（默认 auto）
  LINGMING_SEARCH_ENDPOINT             自定义 HTML 搜索页地址（SearXNG 等），设了就不再走内置引擎链
  LINGMING_TAVILY_KEY                  Tavily API key；配了就优先用 Tavily（结果更稳，需额度）
  LINGMING_FIRECRAWL_KEY               Firecrawl API key（fc- 前缀）；配了就与 Tavily 并行合并扩大召回
  LINGMING_BAIDU_COOKIE                百度 Cookie（BAIDUID=...）；配了百度就能带 cookie 抓结果，绕过安全验证
  LINGMING_HOME                        配置目录，预设存 $LINGMING_HOME/presets.json，默认 ~/.lingming
  LINGMING_PRESET                      默认预设 id（也可用 --preset 覆盖）
  LINGMING_REMOTE_BIN                  remote 子命令在远端执行的命令名，默认 lingming

示例：
  lingming read https://example.com/                    # 不配 key 也能跑，验网络读取能力
  lingming tui                                          # 启动 TUI，输入任务后看 web-search 时间线
  lingming preset list                                  # 查看/管理预设
  lingming prompt "搜索 agent 的最新进展，挑 3 条总结" --allow-host api.deepseek.com
  lingming remote 4090 --prompt "查看 GPU 状态并汇总"
  lingming --allow-host example.com --preset builtin:search-only
  lingming memory list                                  # 查看已记录的任务记忆
  lingming memory mark-wrong --question "喝大水 练薄肌 睡大觉 最早提出者" --lesson "首倡者是孙浩然，不是邵艾伦"
`;

export const MEMORY_HELP_TEXT = `lingming memory —— 查看/维护跨轮任务记忆

平台不公开逐题对错，所以错题经验靠这里手动标记；下一轮遇到相似题时，
agent 会自动注入一条 [Past task notes] 经验（只注入经验，不注入旧答案）。

用法：
  lingming memory list                          列出全部记忆条目（按时间倒序）
  lingming memory mark-wrong --question "<题>" --lesson "<经验>"
                                               标记错题，并写一条可复用经验
  lingming memory mark-correct --question "<题>"  标记答对，清除该题的错题状态

参数：
  --question "<题目文本>"  要标记的题目；也可不写 --question，直接把题目文本跟在操作后
  --lesson "<经验文本>"    mark-wrong 必填：一句「这次为什么错、下次该怎么答」的经验
  --json                   list 时输出机器可读 JSON

说明：
  记忆存于 ~/.lingming/memory/tasks.jsonl（可用 LINGMING_MEMORY_DIR 换目录），
  LINGMING_MEMORY=0 可整体关闭记忆功能。

示例：
  lingming memory list
  lingming memory mark-wrong --question "喝大水 练薄肌 睡大觉 最早提出者" --lesson "首倡者是孙浩然（大一学生），不是邵艾伦"
  lingming memory mark-correct --question "赵泠 回答数"
`;
