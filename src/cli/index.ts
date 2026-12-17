/**
 * CLI 总入口：解析子命令 → 装配配置 → 分派到具体实现。
 *
 * 这里只做"粘合"，不写业务逻辑：每种模式的实现都在各自的文件里，
 * 所以 main 读起来就是一串 case，测试也只需要测被分派到的那一层。
 */
import type { LLMClient } from "../llm/types";
import type { Scope } from "../scope";
import type { ToolDefinition } from "../tools/types";
import { HELP_TEXT, MEMORY_HELP_TEXT, UsageError, parseArgv, version, type Command, type RunOptions } from "./args";
import { MissingApiKeyError, createLLM, createScope, createTools, resolveConfig, type CliConfig } from "./config";
import { createReadlineIO, runChat } from "./chat";
import { createTuiIO, runTui } from "../tui";
import { loadPresetManager } from "./config";
import { runPresetCommand } from "./preset";
import { version as cliVersion } from "./args";
import { formatRead, readUrl } from "./read";
import { formatOutcome, runPromptTask, toJson } from "./prompt";
import { formatDoctor, runDoctor } from "./doctor";
import { buildRemoteCommand, buildSshArgv, runSsh } from "./remote";
import { runBench } from "../bench/runner";
import { listEntries, markCorrect, markWrong, type MemoryEntry } from "../bench/memory";
import { describeError } from "../types";

export interface CliIO {
  out(line?: string): void;
  err(line: string): void;
}

export interface CliOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  io?: Partial<CliIO>;
}

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

export async function main(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const io: CliIO = {
    out: options.io?.out ?? ((line = "") => process.stdout.write(`${line}\n`)),
    err: options.io?.err ?? ((line) => process.stderr.write(`${line}\n`)),
  };

  let command: Command;
  try {
    command = parseArgv(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`lingming: ${err.message}`);
      if (err.hint) io.err(`提示：${err.hint}`);
      io.err("");
      io.err("运行 lingming help 查看用法");
      return EXIT_USAGE;
    }
    throw err;
  }

  switch (command.kind) {
    case "help":
      io.out(HELP_TEXT);
      return EXIT_OK;

    case "version":
      io.out(`lingming ${version()}`);
      return EXIT_OK;

    case "doctor":
      return runDoctorCommand(command, env, io);

    case "chat":
      return runChatCommand(command.options, env, io);

    case "tui":
      return runTuiCommand(command.options, env, io);

    case "preset":
      return runPresetCommand(command.operation, env, io, command.options.json);

    case "memory":
      return runMemoryCommand(command.operation, command.options.json, io);

    case "memory-help":
      io.out(MEMORY_HELP_TEXT);
      return EXIT_OK;

    case "prompt":
      // 带 --baseurl/--key 时走评测通道：一题一进程，stdout 只留结果块
      if (command.bench) {
        return runBenchCommand(command.task, command.bench, command.options, env, io);
      }
      return runPromptCommand(command.task, command.options, env, io);

    case "read":
      return runReadCommand(command, env, io);

    case "remote":
      return runRemoteCommand(command, env, io);
  }
}

interface Assembled {
  config: CliConfig;
  tools: ToolDefinition[];
  scope: Scope;
  llm: LLMClient;
}

/** 装配运行所需的一切；失败时把原因翻成人话，返回退出码而不是抛栈 */
function assemble(options: RunOptions, env: NodeJS.ProcessEnv, io: CliIO): Assembled | number {
  try {
    const config = resolveConfig(options, env);
    return { config, tools: createTools(config), scope: createScope(config), llm: createLLM(config) };
  } catch (err) {
    if (err instanceof MissingApiKeyError) {
      io.err(`lingming: ${err.message}`);
      io.err("提示：先跑 lingming doctor 看环境，或 export LINGMING_API_KEY=sk-...（也可用 DASHSCOPE_API_KEY）");
      return EXIT_USAGE;
    }
    io.err(`lingming: 配置有误：${err instanceof Error ? err.message : String(err)}`);
    return EXIT_USAGE;
  }
}

function describeTarget(config: CliConfig): string {
  const hosts = config.hosts.length > 0 ? config.hosts.join(",") : "未限制";
  return `lingming ${version()} | model=${config.model} | endpoint=${config.baseUrl} | 主机=${hosts} | 工具=${config.tools.length}`;
}

const MEMORY_OUTCOME_LABEL: Record<MemoryEntry["outcome"], string> = {
  unknown: "未判",
  correct: "对",
  wrong: "错",
  error: "报错",
  timeout: "超时",
};

/**
 * `lingming memory`：查看/维护跨轮任务记忆，不需要模型 key。
 * 平台不公开逐题对错，所以错题经验靠这里手动标记，下一轮相似题会自动注入。
 */
function runMemoryCommand(
  operation: Extract<Command, { kind: "memory" }>["operation"],
  json: boolean,
  io: CliIO,
): number {
  switch (operation.action) {
    case "list": {
      const entries = listEntries();
      if (json) {
        io.out(JSON.stringify(entries, null, 2));
        return EXIT_OK;
      }
      if (entries.length === 0) {
        io.out("（暂无记忆条目）跑完评测后，用 lingming memory mark-wrong 标记错题，下一轮相似题会自动注入经验。");
        return EXIT_OK;
      }
      for (const e of entries) {
        const when = new Date(e.at).toLocaleString();
        const label = MEMORY_OUTCOME_LABEL[e.outcome];
        const tools = e.tools.length ? e.tools.join(",") : "—";
        io.out(`[${label}] ${when}  #${e.id}`);
        io.out(`  题目：${e.question.slice(0, 120)}${e.question.length > 120 ? "…" : ""}`);
        if (e.lesson) io.out(`  经验：${e.lesson}`);
        if (e.answer) io.out(`  答案：${e.answer.slice(0, 100)}${e.answer.length > 100 ? "…" : ""}`);
        io.out(`  工具：${tools}${e.durationMs ? `  用时 ${(e.durationMs / 1000).toFixed(1)}s` : ""}`);
        io.out("");
      }
      io.out(`共 ${entries.length} 条。目录：${process.env.LINGMING_MEMORY_DIR || "~/.lingming/memory"}`);
      return EXIT_OK;
    }

    case "mark-wrong":
      markWrong(operation.question, operation.lesson);
      io.out(`已标记错题并写入经验。`);
      io.out(`  题目：${operation.question.slice(0, 120)}`);
      io.out(`  经验：${operation.lesson}`);
      io.out("下一轮遇到相似题时会自动注入这条经验（不会注入旧答案）。");
      return EXIT_OK;

    case "mark-correct":
      markCorrect(operation.question);
      io.out(`已标记答对：${operation.question.slice(0, 120)}`);
      io.out("若之前有这条题的错题标记，已清除，不再注入错题经验。");
      return EXIT_OK;
  }
}

async function runChatCommand(options: RunOptions, env: NodeJS.ProcessEnv, io: CliIO): Promise<number> {
  const ready = assemble(options, env, io);
  if (typeof ready === "number") return ready;

  if (!options.quiet) {
    io.out(describeTarget(ready.config));
    io.out("");
  }

  const { io: chatIO, close } = createReadlineIO();
  try {
    await runChat({
      llm: ready.llm,
      tools: ready.tools,
      scope: ready.scope,
      role: ready.config.role,
      io: chatIO,
      verbose: !options.quiet,
      name: "lingming",
      extraRules: ready.config.preset?.extraRules,
    });
  } finally {
    close();
  }
  return EXIT_OK;
}

/** TUI：与交互聊天共用同一份装配，只是呈现层换成终端界面 */
async function runTuiCommand(options: RunOptions, env: NodeJS.ProcessEnv, io: CliIO): Promise<number> {
  const ready = assemble(options, env, io);
  if (typeof ready === "number") return ready;

  const { io: tuiIO, close } = createTuiIO();
  try {
    await runTui({
      llm: ready.llm,
      tools: ready.tools,
      scope: ready.scope,
      role: ready.config.role,
      extraRules: ready.config.preset?.extraRules,
      presetManager: loadPresetManager(env),
      name: "lingming",
      version: cliVersion(),
      io: tuiIO,
    });
  } finally {
    close();
  }
  return EXIT_OK;
}

async function runPromptCommand(
  task: string,
  options: RunOptions,
  env: NodeJS.ProcessEnv,
  io: CliIO,
): Promise<number> {
  const ready = assemble(options, env, io);
  if (typeof ready === "number") return ready;

  const outcome = await runPromptTask(task, {
    llm: ready.llm,
    tools: ready.tools,
    scope: ready.scope,
    role: ready.config.role,
    extraRules: ready.config.preset?.extraRules,
    io: { print: (line?: string) => io.out(line) },
    verbose: !options.quiet && !options.json,
    name: "lingming",
  });

  if (options.json) {
    io.out(toJson(outcome));
  } else {
    for (const line of formatOutcome(outcome)) io.out(line);
  }

  return outcome.result.status === "completed" ? EXIT_OK : EXIT_FAIL;
}

/**
 * 评测通道：平台契约要求的输出纪律都在这里收口。
 * stdout 只允许出现一对 <hb_result> 与其间的 JSON，进度一律写 stderr ——
 * 混一行日志进结果块，整题就判 output_error。
 */
async function runBenchCommand(
  task: string,
  bench: { baseUrl: string; key: string },
  options: RunOptions,
  env: NodeJS.ProcessEnv,
  io: CliIO,
): Promise<number> {
  let result;
  try {
    result = await runBench({
      baseUrl: bench.baseUrl,
      apiKey: bench.key,
      task,
      env,
      model: options.model,
      maxTurns: options.maxTurns,
      maxToolCalls: options.maxToolCalls,
      log: (line) => io.err(line),
    });
  } catch (err) {
    io.err(`lingming: 评测任务异常：${describeError(err)}`);
    return EXIT_FAIL;
  }

  for (const warning of result.meta.warnings) io.err(`[bench] 警告：${warning}`);

  const payload = { answer: result.answer, outputs: result.outputs, trace: result.trace };
  io.out("<hb_result>");
  io.out(JSON.stringify(payload, null, 2));
  io.out("</hb_result>");

  // 退出码只表示"有没有把结果交出去"：结果块已完整输出就是 0。
  // 若因为轮次用尽/超时返回非零，Runner 会直接判 agent_failed，连答案都不评分；
  // 而"答得不好"至少还能拿 accuracy 的分，所以这里不跟随 agent 的 status。
  return EXIT_OK;
}

/**
 * `lingming read` 不装配 LLM —— 网络读取是内核能力，跟有没有 key 无关。
 * 主机白名单仍走同一份配置，所以 --allow-host 在这里和 agent 里含义一致。
 */
async function runReadCommand(
  command: Extract<Command, { kind: "read" }>,
  env: NodeJS.ProcessEnv,
  io: CliIO,
): Promise<number> {
  const config = resolveConfig(command.options, env);
  const result = await readUrl({
    url: command.url,
    hosts: config.hosts,
    maxBytes: command.maxBytes,
    raw: command.raw,
  });

  if (command.options.json) {
    io.out(JSON.stringify(result, null, 2));
  } else {
    for (const line of formatRead(result, { full: command.full })) io.out(line);
  }

  return result.ok ? EXIT_OK : EXIT_FAIL;
}

async function runDoctorCommand(
  command: Extract<Command, { kind: "doctor" }>,
  env: NodeJS.ProcessEnv,
  io: CliIO,
): Promise<number> {
  const report = await runDoctor({ env, options: command.options });

  if (command.json) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    for (const line of formatDoctor(report)) io.out(line);
  }

  if (report.failed > 0) return EXIT_FAIL;
  if (command.strict && report.warned > 0) return EXIT_FAIL;
  return EXIT_OK;
}

async function runRemoteCommand(
  command: Extract<Command, { kind: "remote" }>,
  env: NodeJS.ProcessEnv,
  io: CliIO,
): Promise<number> {
  const config = resolveConfig(command.options, env);

  let remoteCommand: string;
  try {
    remoteCommand = buildRemoteCommand(
      command.prompt ? { kind: "prompt", task: command.prompt } : { kind: "chat" },
      {
        bin: config.remoteBin,
        hosts: config.hosts,
        model: command.options.model,
        baseUrl: command.options.baseUrl,
        maxTurns: command.options.maxTurns,
        maxToolCalls: command.options.maxToolCalls,
        json: command.options.json,
      },
    );
  } catch (err) {
    io.err(`lingming: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_USAGE;
  }

  if (!command.options.quiet) {
    io.out(`ssh ${command.host} -> ${remoteCommand}`);
    io.out("");
  }

  try {
    const { code } = await runSsh(buildSshArgv(command.host, remoteCommand, { interactive: !command.prompt }));
    return code;
  } catch (err) {
    io.err(`lingming: ${err instanceof Error ? err.message : String(err)}`);
    io.err("提示：lingming doctor 会列出 ~/.ssh/config 里可用的 Host 别名");
    return EXIT_FAIL;
  }
}
