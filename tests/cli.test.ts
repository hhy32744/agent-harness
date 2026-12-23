/**
 * CLI 层测试：全部离线、零网络、零费用。
 *
 * 覆盖四类：
 *   1) 参数解析（纯函数，最容易写错也最容易测）
 *   2) 配置优先级（命令行 > LINGMING_* > DEEPSEEK_* > 默认）
 *   3) 交互会话的上下文保持（这是"聊天"能不能用的唯一关键点）
 *   4) doctor / remote 的判定与命令拼装
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Scope, ScriptedLLM, ToolRegistry, say } from "../src";
import type { ChatRequest } from "../src";
import { UsageError, parseArgv, parseHosts } from "../src/cli/args";
import { listEntries, markCorrect, markWrong, startTask, endTask } from "../src/bench/memory";
import { runChat } from "../src/cli/chat";
import { resolveConfig } from "../src/cli/config";
import { parseSshHosts, runDoctor } from "../src/cli/doctor";
import { loadDotEnv } from "../src/cli/env";
import { main } from "../src/cli/index";
import { runPromptTask, toJson } from "../src/cli/prompt";
import { extractTitle, formatRead, htmlToText, readUrl } from "../src/cli/read";
import { buildRemoteCommand, buildSshArgv, shellQuote } from "../src/cli/remote";
import {
  createWebSearchTool,
  mergeHits,
  hitCoverage,
  normalizeProvider,
  parseBaiduHtml,
  parseBaiduMobileHtml,
  parseDuckDuckGoHtml,
  parseFirecrawlJson,
  parseQkHtml,
  parseSearchHtml,
  parseSoHtml,
  resolveSearchChain,
} from "../src/tools/builtin/websearch";
import { createToolset } from "../src/tools/toolset";
import { hasProxyEnv, proxyFetch, resetProxyFetch } from "../src/net/proxy";

// ===== 参数解析 =====

test("不带参数进入交互聊天", () => {
  const cmd = parseArgv([]);
  assert.equal(cmd.kind, "chat");
});

test("prompt 子命令把多个词拼成一句任务，并解析出限制参数", () => {
  const cmd = parseArgv(["prompt", "抓取首页", "并总结", "--allow-host", "example.com,https://a.test/x", "--max-turns", "3"]);
  assert.equal(cmd.kind, "prompt");
  if (cmd.kind !== "prompt") return;
  assert.equal(cmd.task, "抓取首页 并总结");
  assert.deepEqual(cmd.options.hosts, ["example.com", "a.test"]);
  assert.equal(cmd.options.maxTurns, 3);
});

test("doctor 与 remote 子命令解析", () => {
  const doctor = parseArgv(["doctor", "--json", "--strict"]);
  assert.equal(doctor.kind, "doctor");
  if (doctor.kind === "doctor") {
    assert.equal(doctor.json, true);
    assert.equal(doctor.strict, true);
  }

  const remote = parseArgv(["remote", "4090", "--prompt", "查看 GPU 状态"]);
  assert.equal(remote.kind, "remote");
  if (remote.kind === "remote") {
    assert.equal(remote.host, "4090");
    assert.equal(remote.prompt, "查看 GPU 状态");
  }

  const remoteChat = parseArgv(["remote", "node03"]);
  assert.equal(remoteChat.kind, "remote");
  if (remoteChat.kind === "remote") assert.equal(remoteChat.prompt, undefined);
});

test("未知子命令 / 缺任务文本 / 未知选项都抛 UsageError", () => {
  assert.throws(() => parseArgv(["bogus"]), UsageError);
  assert.throws(() => parseArgv(["prompt"]), UsageError);
  assert.throws(() => parseArgv(["--nope"]), UsageError);
  assert.throws(() => parseArgv(["--model"]), UsageError);
});

test("--allow-host 支持 URL、通配符与去重", () => {
  assert.deepEqual(parseHosts("https://Example.com/a/b, *.foo.com ,example.com"), ["example.com", "*.foo.com"]);
  assert.deepEqual(parseHosts(undefined), []);
});

// ===== 网络读取（lingming read）=====

test("read 子命令解析 URL 与三个开关", () => {
  const cmd = parseArgv(["read", "https://example.com/", "--raw", "--full", "--max-bytes", "2048"]);
  assert.equal(cmd.kind, "read");
  if (cmd.kind !== "read") return;
  assert.equal(cmd.url, "https://example.com/");
  assert.equal(cmd.raw, true);
  assert.equal(cmd.full, true);
  assert.equal(cmd.maxBytes, 2048);
});

test("read 缺 URL 或给多个位置参数都报用法错误", () => {
  assert.throws(() => parseArgv(["read"]), UsageError);
  assert.throws(() => parseArgv(["read", "https://a.com", "https://b.com"]), UsageError);
});

test("htmlToText 丢脚本样式、块级断行、解实体", () => {
  const html = [
    "<html><head><title>标题 &amp; 副题</title><style>body{color:red}</style></head>",
    "<body><h1>大标题</h1><script>var leak = 1;</script>",
    "<p>第一段&nbsp;文字</p><p>第二段</p></body></html>",
  ].join("");
  const text = htmlToText(html);
  assert.ok(!text.includes("var leak"), "脚本内容必须丢掉");
  assert.ok(!text.includes("color:red"), "样式内容必须丢掉");
  assert.ok(text.includes("大标题"));
  assert.ok(text.includes("第一段 文字"), "&nbsp; 应还原成空格");
  assert.ok(text.split("\n").includes("第二段"), "块级标签应断行");
  assert.equal(extractTitle(html), "标题 & 副题");
});

test("readUrl 与 agent 走同一个 web_fetch，并解析出正文", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("<title>Hi</title><p>hello world</p>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof fetch;
  try {
    const r = await readUrl({ url: "https://example.com/" });
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
    assert.equal(r.title, "Hi");
    assert.ok(r.body.includes("hello world"));
  } finally {
    globalThis.fetch = original;
  }
});

test("readUrl 同样受主机白名单约束", async () => {
  const r = await readUrl({ url: "https://example.com/", hosts: ["other.com"] });
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /白名单/);
});

test("readUrl 能通过真实 socket 读一个 http 页面（只走回环）", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<title>loopback</title><p>read works</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const r = await readUrl({ url: `http://127.0.0.1:${port}/` });
    assert.equal(r.status, 200);
    assert.equal(r.title, "loopback");
    assert.ok(r.body.includes("read works"));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("formatRead 默认截断正文，--full 时给全部", () => {
  const body = "x".repeat(5000);
  const result = {
    ok: true,
    url: "https://example.com/",
    status: 200,
    contentType: "text/html",
    bytes: 5000,
    truncated: false,
    elapsedMs: 1,
    title: "t",
    body,
  };
  const brief = formatRead(result).join("\n");
  const full = formatRead(result, { full: true }).join("\n");
  assert.ok(brief.includes("--full"), "截断时应提示怎么看全文");
  assert.ok(brief.length < full.length);
});

// ===== 配置优先级 =====

test("配置优先级：命令行 > LINGMING_* > DEEPSEEK_* > 默认", () => {
  const env = { LINGMING_API_KEY: "k-lingming", DEEPSEEK_API_KEY: "k-ds", DEEPSEEK_MODEL: "deepseek-reasoner", LINGMING_MODE: "" };
  const config = resolveConfig({ hosts: [], json: false, quiet: false }, env);
  assert.equal(config.apiKey, "k-lingming");
  assert.equal(config.model, "deepseek-reasoner");
  assert.equal(config.baseUrl, "https://api.deepseek.com");
  assert.deepEqual(config.tools, ["web_search", "web_fetch", "extract_links", "extract_images", "read_image", "save_markdown"]);

  const overridden = resolveConfig({ hosts: [], json: false, quiet: false, model: "cli-model" }, env);
  assert.equal(overridden.model, "cli-model");
});

test("只设 DASHSCOPE_API_KEY 时自动推导端点与模型", () => {
  const config = resolveConfig({ hosts: [], json: false, quiet: false }, { DASHSCOPE_API_KEY: "sk-dash" });
  assert.equal(config.apiKey, "sk-dash");
  assert.equal(config.baseUrl, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  assert.equal(config.model, "deepseek-v4.1-flash-1017");

  // 显式指定仍然最高优先级
  const explicit = resolveConfig(
    { hosts: [], json: false, quiet: false, model: "qwen-max", baseUrl: "https://my-proxy/v1" },
    { DASHSCOPE_API_KEY: "sk-dash" },
  );
  assert.equal(explicit.model, "qwen-max");
  assert.equal(explicit.baseUrl, "https://my-proxy/v1");
});

test("多个密钥并存时 DASHSCOPE 兜底，不抢已有 provider 的默认值", () => {
  const dashOnly = resolveConfig({ hosts: [], json: false, quiet: false }, { DASHSCOPE_API_KEY: "sk-dash" });
  assert.equal(dashOnly.model, "deepseek-v4.1-flash-1017");

  const withDeepseek = resolveConfig(
    { hosts: [], json: false, quiet: false },
    { DASHSCOPE_API_KEY: "sk-dash", DEEPSEEK_API_KEY: "sk-ds" },
  );
  assert.equal(withDeepseek.apiKey, "sk-ds");
  assert.equal(withDeepseek.baseUrl, "https://api.deepseek.com");
  assert.equal(withDeepseek.model, "deepseek-chat");

  const withLingming = resolveConfig(
    { hosts: [], json: false, quiet: false },
    { DASHSCOPE_API_KEY: "sk-dash", LINGMING_API_KEY: "sk-lingming" },
  );
  assert.equal(withLingming.apiKey, "sk-lingming");
  assert.equal(withLingming.model, "deepseek-chat");
});

// ===== 交互会话 =====

function fakeIO(lines: string[]) {
  const out: string[] = [];
  let i = 0;
  return {
    out,
    io: {
      async ask(): Promise<string | null> {
        return i < lines.length ? lines[i++]! : null;
      },
      print(line = ""): void {
        out.push(line);
      },
    },
  };
}

function chatDeps(llm: ScriptedLLM, lines: string[]) {
  const fake = fakeIO(lines);
  return {
    fake,
    options: {
      llm,
      tools: [],
      scope: new Scope({ maxTurns: 2, maxToolCalls: 2 }),
      role: "测试助手",
      io: fake.io,
    },
  };
}

test("交互模式复用同一会话：第二轮能看到第一轮的问与答", async () => {
  const seen: string[][] = [];
  const llm = new ScriptedLLM([
    (req: ChatRequest) => {
      seen.push(req.messages.map((m) => `${m.role}:${m.content}`));
      return say("第一次回答");
    },
    (req: ChatRequest) => {
      seen.push(req.messages.map((m) => `${m.role}:${m.content}`));
      return say("第二次回答");
    },
  ]);
  const { options } = chatDeps(llm, ["第一问", "第二问"]);

  const outcome = await runChat(options);

  assert.equal(outcome.tasks, 2);
  assert.equal(outcome.reason, "eof");
  assert.equal(seen.length, 2);
  assert.ok(seen[1]!.includes("user:第一问"), "第二轮应带上第一轮的问题");
  assert.ok(seen[1]!.includes("assistant:第一次回答"), "第二轮应带上第一轮的回答");
  assert.ok(seen[1]!.includes("user:第二问"));
});

test("/reset 清空上下文，/exit 退出且不再调用模型", async () => {
  const seen: string[][] = [];
  const llm = new ScriptedLLM([
    (req: ChatRequest) => {
      seen.push(req.messages.map((m) => m.role));
      return say("答一");
    },
    (req: ChatRequest) => {
      seen.push(req.messages.map((m) => m.role));
      return say("答二");
    },
  ]);
  const { options, fake } = chatDeps(llm, ["问题一", "/reset", "问题二", "/exit"]);

  const outcome = await runChat(options);

  assert.equal(outcome.reason, "exit");
  assert.equal(outcome.tasks, 2);
  // 重置后的请求里只有 system + user
  assert.deepEqual(seen[1], ["system", "user"]);
  assert.ok(fake.out.some((l) => l.includes("已清空上下文")));
  assert.ok(fake.out.some((l) => l === "bye"));
});

test("/help 与未知命令都有反馈，空行被忽略", async () => {
  const llm = new ScriptedLLM([say("ok")]);
  const { options, fake } = chatDeps(llm, ["", "   ", "/help", "/nope", "/exit"]);

  await runChat(options);

  const text = fake.out.join("\n");
  assert.match(text, /\/exit/);
  assert.match(text, /未知命令 \/nope/);
  assert.equal(llm.calls, 0);
});

// ===== prompt 模式 =====

test("prompt 模式一次任务一个会话，JSON 结构稳定", async () => {
  const outcome = await runPromptTask("你好", {
    llm: new ScriptedLLM([say("你好，我是测试助手")]),
    tools: [],
    scope: new Scope({ maxTurns: 2, maxToolCalls: 2 }),
    role: "测试助手",
    io: { print: () => {} },
  });

  assert.equal(outcome.result.status, "completed");
  const json = JSON.parse(toJson(outcome)) as Record<string, unknown>;
  assert.equal(json.status, "completed");
  assert.equal(json.text, "你好，我是测试助手");
  assert.equal(json.turns, 1);
  assert.equal(typeof json.sessionId, "string");
});

// ===== doctor =====

const okFetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes("/models")) {
    return new Response(JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }), {
      headers: { "content-type": "application/json" },
    });
  }
  return new Response("<html>ok</html>", { headers: { "content-type": "text/html" } });
}) as typeof fetch;

test("doctor：没有密钥时只警告，不判定失败", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lingming-doctor-"));
  const report = await runDoctor({ env: {}, cwd, fetchImpl: okFetch, sshConfigPath: join(cwd, "no-config") });

  const key = report.checks.find((c) => c.name === "模型密钥");
  assert.equal(key?.status, "warn");
  assert.equal(report.failed, 0);
  assert.equal(report.ok, true);
});

test("doctor：有密钥且端点可用时全部通过，能报出模型数量", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lingming-doctor-"));
  const cfg = join(cwd, "config");
  await writeFile(cfg, "Host 4090\n  HostName 10.0.0.2\nHost node03 *.wild\n", "utf8");

  const report = await runDoctor({
    env: { LINGMING_API_KEY: "sk-1234567890abcdef" },
    cwd,
    fetchImpl: okFetch,
    sshConfigPath: cfg,
  });

  const endpoint = report.checks.find((c) => c.name === "模型端点");
  assert.equal(endpoint?.status, "ok");
  assert.match(endpoint!.detail, /2 个可用模型/);

  const ssh = report.checks.find((c) => c.name === "SSH 主机");
  assert.match(ssh!.detail, /4090/);
  assert.doesNotMatch(ssh!.detail, /wild/);
  assert.equal(report.ok, true);
});

test("doctor：密钥被拒绝判为失败，退出码非 0", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lingming-doctor-"));
  const deny = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;

  const report = await runDoctor({
    env: { LINGMING_API_KEY: "sk-bad-key-000000" },
    cwd,
    fetchImpl: deny,
    sshConfigPath: join(cwd, "none"),
  });

  assert.equal(report.failed, 1);
  assert.equal(report.ok, false);
  const endpoint = report.checks.find((c) => c.name === "模型端点");
  assert.match(endpoint!.detail, /401/);
});

test("parseSshHosts 跳过通配符与否定写法", () => {
  const hosts = parseSshHosts(`
Host 4090
  HostName 10.0.0.2
Host node03 node04
Host *.wild !bad
Host *
`);
  assert.deepEqual(hosts, ["4090", "node03", "node04"]);
});

// ===== remote =====

test("远端命令按参数整体引用，不会把任务文本拆成 shell 命令", () => {
  assert.equal(shellQuote("hello"), "hello");
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("it's"), `'it'\\''s'`);

  const cmd = buildRemoteCommand(
    { kind: "prompt", task: "查看 GPU 状态; rm -rf /" },
    { bin: "lingming", hosts: ["node03"], maxTurns: 3 },
  );
  assert.equal(cmd, `lingming prompt '查看 GPU 状态; rm -rf /' --allow-host node03 --max-turns 3`);

  assert.deepEqual(buildSshArgv("4090", "lingming", { interactive: true }), ["ssh", "-t", "--", "4090", "lingming"]);
  assert.deepEqual(buildSshArgv("4090", "lingming prompt hi"), ["ssh", "--", "4090", "lingming prompt hi"]);
});

// ===== 主入口分派 =====

test("main：help 返回 0；缺密钥的 prompt 返回 2 并给出提示", async () => {
  const helpOut: string[] = [];
  const helpCode = await main(["help"], { env: {}, io: { out: (l = "") => helpOut.push(l), err: () => {} } });
  assert.equal(helpCode, 0);
  assert.match(helpOut.join("\n"), /lingming prompt/);

  const errOut: string[] = [];
  const code = await main(["prompt", "随便跑个任务"], {
    env: {},
    io: { out: () => {}, err: (l) => errOut.push(l) },
  });
  assert.equal(code, 2);
  assert.match(errOut.join("\n"), /缺少模型密钥/);

  const usageErr: string[] = [];
  const usageCode = await main(["bogus"], { env: {}, io: { out: () => {}, err: (l) => usageErr.push(l) } });
  assert.equal(usageCode, 2);
  assert.match(usageErr.join("\n"), /未知子命令/);
});

// ===== web_search =====

const SEARCH_HTML = `
<div class="result results_links">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&amp;rut=abc">标题 &amp; 一</a>
  <a class="result__snippet" href="x">摘要一 <b>高亮</b></a>
</div>
<div class="result results_links">
  <a rel="nofollow" class="result__a" href="https://b.test/doc">第二条</a>
  <a class="result__snippet">摘要二</a>
</div>
`;

test("web_search 解析搜索页：还原真实 URL、去标签、配对摘要", () => {
  const hits = parseDuckDuckGoHtml(SEARCH_HTML, 8);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0], { title: "标题 & 一", url: "https://example.com/a?x=1", snippet: "摘要一 高亮" });
  assert.equal(hits[1]!.url, "https://b.test/doc");
  assert.equal(hits[1]!.snippet, "摘要二");
});

test("web_search 工具返回结构化结果，且受工具白名单约束", async () => {
  const tool = createWebSearchTool({
    endpoint: "https://search.test/html/",
    fetchImpl: (async () => new Response(SEARCH_HTML, { headers: { "content-type": "text/html" } })) as typeof fetch,
  });
  const registry = new ToolRegistry().register(tool);
  const scope = new Scope({ allowedTools: ["web_search"] });

  const ok = await registry.invoke({ id: "c1", name: "web_search", args: { query: "agent" } }, { scope, sessionId: "s", logger: () => {} });
  assert.equal(ok.isError, false);
  const payload = JSON.parse(ok.content) as { count: number; results: Array<{ url: string }> };
  assert.equal(payload.count, 2);
  assert.equal(payload.results[0]!.url, "https://example.com/a?x=1");

  const denied = await registry.invoke(
    { id: "c2", name: "web_search", args: { query: "agent" } },
    { scope: new Scope({ allowedTools: ["web_fetch"] }), sessionId: "s", logger: () => {} },
  );
  assert.equal(denied.isError, true);
  assert.match(denied.content, /不在白名单/);
});

test("web_search 遇到非 2xx 或空结果时返回可读错误", async () => {
  const failing = createWebSearchTool({
    fetchImpl: (async () => new Response("blocked", { status: 429 })) as typeof fetch,
  });
  const registry = new ToolRegistry().register(failing);
  const scope = new Scope({ allowedTools: ["web_search"] });

  const msg = await registry.invoke({ id: "c1", name: "web_search", args: { query: "x" } }, { scope, sessionId: "s", logger: () => {} });
  assert.equal(msg.isError, true);
  assert.match(msg.content, /429/);
});

test("web_search 能解析必应结构，并还原 /ck/a 跳转链接", () => {
  const b64 = Buffer.from("https://real.test/path?a=1", "utf8").toString("base64url");
  const html = `
<ol id="b_results">
  <li class="b_algo"><h2><a target="_blank" href="https://nvidia.test/4090">RTX <strong>4090</strong> 规格</a></h2>
    <div class="b_caption"><p class="b_lineclamp2">24GB 显存 &amp; 450W 功耗</p></div></li>
  <li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${b64}&amp;ntb=1">跳转结果</a></h2>
    <div class="b_caption"><p class="b_lineclamp4 b_algoSlug">摘要二</p></div></li>
</ol>`;
  const hits = parseSearchHtml(html, 5);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0], { title: "RTX 4090 规格", url: "https://nvidia.test/4090", snippet: "24GB 显存 & 450W 功耗" });
  assert.equal(hits[1]!.url, "https://real.test/path?a=1");
  assert.equal(hits[1]!.snippet, "摘要二");
});

test("createToolset 拒绝未知工具名并列出可选值", () => {
  assert.throws(() => createToolset(["nope"]), /未知工具 nope/);
  assert.equal(createToolset(["web_fetch", "web_search"]).length, 2);
});

// ===== web_search 多引擎 / 回退 / 质量闸门 =====

const SO_HTML = `
<ul class="result">
  <li class="res-list"> <style>.x{color:red}</style> 其他人还搜了 AI生成内容 <a href="https://hao.360.com/">导航</a> </li>
  <li class="res-list"> <h3  class="res-title"><a href="https://www.so.com/link?m=abc" data-mdurl="https://difang.gmw.cn/gd/news_1.htm">湛江<em>海味</em>闯进<em>酸奶</em>杯!全国首创把<em>沙虫</em>做成酸奶_光明网</a></h3>
    <p class="res-desc"><span class="gray">2026年9月2日 - </span><span data-result-summary>由岭南师范学院联合企业研发的<em>沙虫</em><em>酸奶</em>正式中试投产</span></p></li>
  <li class="res-list"> <h3><a href="https://www.so.com/link?m=def" data-mdurl="https://www.lingnan.edu.cn/info/1.htm">沙虫生蚝酸奶正式投产-岭南师范学院</a></h3>
    <p class="res-desc"><span data-result-summary>国内首创的海洋功能性发酵乳制品</span></p></li>
</ul>`;

test("web_search 解析 360：取 data-mdurl 真实地址、还原被高亮切断的中文、跳过导航卡片", () => {
  const hits = parseSoHtml(SO_HTML, 5);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0], {
    title: "湛江海味闯进酸奶杯!全国首创把沙虫做成酸奶_光明网",
    url: "https://difang.gmw.cn/gd/news_1.htm",
    snippet: "由岭南师范学院联合企业研发的沙虫酸奶正式中试投产",
  });
  assert.equal(hits[1]!.url, "https://www.lingnan.edu.cn/info/1.htm");
  // 自动识别器也要能认出 360 页面
  assert.equal(parseSearchHtml(SO_HTML, 5)[0]!.url, hits[0]!.url);
});

test("web_search 解析百度：取 mu 属性里的真实地址", () => {
  const html = `
<div class="result c-container xpath-log" mu="https://weibo.com/2302292872/RhtAku8fH">
  <h3 class="t"><a href="http://www.baidu.com/link?url=xyz">苹果CEO <em>张铁牛</em> 来自太平洋科技 - 微博</a></h3>
  <div class="c-abstract">苹果新任 CEO John Ternus 被网友玩梗，起了<em>张铁牛</em>这个外号</div>
</div>
<div class="result c-container" mu="https://yule.sohu.com/a/1.htm">
  <h3><a href="/link?url=abc">张铁牛连爆猛料</a></h3>
  <span class="content-right_8Zs40">爆料者是剧组美工张铁牛</span>
</div>`;
  const hits = parseBaiduHtml(html, 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.url, "https://weibo.com/2302292872/RhtAku8fH");
  assert.equal(hits[0]!.title, "苹果CEO 张铁牛 来自太平洋科技 - 微博");
  assert.match(hits[0]!.snippet, /John Ternus/);
  assert.equal(hits[1]!.snippet, "爆料者是剧组美工张铁牛");
});

test("web_search 解析百度移动版：取 data-log JSON 的 mu、s-text 标题、s-data 摘要", () => {
  const html = `
<div class="c-result result" srcid="1" data-log='{"fm":"alop","mu":"https://news.test/a.htm","logCommonInfo":{}}'>
  <div class="c-result-content">
    <article class="cosc-card">
      <h3 class="cosc-title"><span class="cosc-title-slot"><a href="https://m.baidu.com/from=0/..."><span class="tts-b-hl"><!--s-text-->薄肌理论<em>孙浩然</em>首倡<!--/s-text--></span></span></a></span></h3>
      <div data-module="pure-summary">
        <!--s-data:{"summaryData":{"generalLines":[{"data":[{"text":"孙浩然，本科在读，最早提出\\u201c喝大水练薄肌睡大觉\\u201d这套口号"}]}]}}-->
      </div>
    </article>
  </div>
</div>
<div class="c-result result" srcid="2" data-log='{"fm":"alop","mu":"https://news.test/b.htm"}'>
  <div class="c-result-content">
    <article class="cosc-card">
      <h3 class="cosc-title"><span class="cosc-title-slot"><!--s-text-->相关搜索<!--/s-text--></span></h3>
      <div data-module="pure-summary"><!--s-data:{"summaryData":{}}--></div>
    </article>
  </div>
</div>`;
  const hits = parseBaiduMobileHtml(html, 5);
  assert.equal(hits.length, 1, "相关搜索这种非结果卡应被过滤");
  assert.equal(hits[0]!.url, "https://news.test/a.htm");
  assert.equal(hits[0]!.title, "薄肌理论孙浩然首倡");
  assert.match(hits[0]!.snippet, /孙浩然/);
  assert.match(hits[0]!.snippet, /喝大水练薄肌睡大觉/);
});

test("web_search 解析神马/夸克：同一套 qk 模板，取块内外链并跳过站内链接", () => {
  const html = `
<div class="sc sc_structure_template_normal" data-sc="{&quot;ads&quot;:0}">
  <div class="qk-card">
    <div class="qk-title"><div class="qk-title-content">
      <a href="https://www.vnet.com/xshow/1212/89984.htm" class="qk-link-wrapper">
        <div class="qk-title-text-wrapper"><div class="qk-title-text qk-font-bold">MiniMax <em>上市开支</em>披露-世纪互联</div></div>
      </a>
    </div></div>
    <div class="summary-section">
      <a href="https://www.vnet.com/xshow/1212/89984.htm" class="qk-link-wrapper">
        <div class="qk-paragraph"><div class="qk-paragraph-content"><div class="qk-paragraph-value">
          <div class="qk-paragraph-text">招股书显示，上市开支约 <em>2.5</em> 亿美元。</div>
        </div></div></div>
      </a>
    </div>
  </div>
</div>
<div class="sc sc_structure_template_normal">
  <div class="qk-title-content"><a href="https://m.sm.cn/s?q=x" class="qk-link-wrapper"><div class="qk-title-text">站内链接应被跳过</div></a></div>
</div>`;
  const hits = parseQkHtml(html, 5);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.url, "https://www.vnet.com/xshow/1212/89984.htm");
  assert.match(hits[0]!.title, /MiniMax 上市开支披露/);
  assert.match(hits[0]!.snippet, /2\.5 亿美元/);
});

test("搜索质量闸门：必应退化成单字词典结果时判 0，真正命中实体时判高分", () => {
  const junk = [{ title: "张（汉语汉字）_百度百科", url: "https://baike.baidu.com/item/张", snippet: "张为形声字，从弓、长声" }];
  const good = [
    { title: "#苹果CEO 张铁牛# 来自太平洋科技 - 微博", url: "https://weibo.com/1", snippet: "苹果新任 CEO John Ternus 被网友起了张铁牛这个中文外号" },
  ];
  assert.equal(hitCoverage("张铁牛在网络上指的是谁", junk), 0);
  assert.equal(hitCoverage("张铁牛在网络上指的是谁", good), 1);
  assert.ok(hitCoverage("湛江沙虫酸奶是谁提出的创意", [
    { title: "湛江海味闯进酸奶杯", url: "https://a.test/1", snippet: "沙虫酸奶在湛江投产" },
  ]) > 0.5);
});

test("代理：认 HTTPS_PROXY/HTTP_PROXY 的大小写两种写法，没配时原样复用全局 fetch", () => {
  assert.equal(hasProxyEnv({}), false);
  assert.equal(hasProxyEnv({ HTTPS_PROXY: "http://127.0.0.1:1" }), true);
  assert.equal(hasProxyEnv({ http_proxy: "http://127.0.0.1:1" }), true);
  assert.equal(hasProxyEnv({ ALL_PROXY: "socks5://127.0.0.1:1" }), true);
  // 没有代理变量时必须与引入本模块前完全一致：直接返回全局 fetch，不做任何包装
  resetProxyFetch();
  assert.equal(proxyFetch({}), fetch);
});

test("搜索链自动路由：中文走 百度/360/夸克/必应，英文走必应，API 后端默认关闭省额度", () => {
  assert.deepEqual(resolveSearchChain({ query: "湛江沙虫酸奶是谁提出的创意" }), ["baidu", "so", "quark", "bing"]);
  assert.deepEqual(resolveSearchChain({ query: "python asyncio tutorial" }), ["bing", "so"]);
  // API 后端（Tavily/Firecrawl）默认关闭省额度：即使传了 key 也不进自动链，v3 再启用
  assert.deepEqual(resolveSearchChain({ query: "张铁牛是谁", apiKey: "tvly-x" }), [
    "baidu",
    "so",
    "quark",
    "bing",
  ]);
  assert.deepEqual(resolveSearchChain({ query: "x", endpoint: "https://searx.test/search" }), ["custom"]);
  // 显式指定 provider 仍可绕过关闭状态，用于手动测试
  assert.deepEqual(resolveSearchChain({ provider: "tavily", query: "x", apiKey: "tvly-x" }), ["tavily"]);
  assert.equal(normalizeProvider("360"), "so");
  assert.equal(normalizeProvider("神马"), "shenma");
  assert.equal(normalizeProvider("quark"), "quark");
  assert.equal(normalizeProvider("DDG"), "duckduckgo");
  assert.equal(normalizeProvider(undefined), "auto");
});

test("web_search 并行打多个引擎并融合结果：一家跑偏不拖累整题", async () => {
  const calls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    // 百度移动端搜索前会先预热 m.baidu.com 首页拿 BAIDUID（降低撞验证码概率）
    if (url === "https://m.baidu.com/") {
      return new Response("<html>百度首页</html>", {
        headers: { "content-type": "text/html", "set-cookie": "BAIDUID=TEST123:FG=1; path=/; domain=.baidu.com" },
      });
    }
    if (url.includes("so.com")) {
      // 360 这次只回了无关内容（模拟页面改版 / 被降级）
      return new Response(SO_HTML.replace(/沙虫|酸奶|湛江/g, "旅游"), { headers: { "content-type": "text/html" } });
    }
    return new Response(
      `<ol><li class="b_algo"><h2><a href="https://news.test/1">张铁牛 是网友给苹果新 CEO 起的中文外号</a></h2>
       <p class="b_lineclamp2">John Ternus 被国内网友叫张铁牛</p></li></ol>`,
      { headers: { "content-type": "text/html" } },
    );
  }) as typeof fetch;

  const tool = createWebSearchTool({ fetchImpl: fakeFetch, deepPages: [] });
  const registry = new ToolRegistry().register(tool);
  const res = await registry.invoke(
    { id: "c1", name: "web_search", args: { query: "张铁牛在网络上指的是谁" } },
    { scope: new Scope({ allowedTools: ["web_search"] }), sessionId: "s", logger: () => {} },
  );
  const payload = JSON.parse(res.content) as {
    provider: string;
    engines?: string[];
    results: Array<{ url: string }>;
    tried?: Array<{ provider: string; reason: string }>;
  };

  // 命中率最高的引擎作为 provider，但结果来自多引擎融合
  assert.equal(payload.provider, "bing");
  assert.ok((payload.engines ?? []).includes("bing"));
  assert.equal(payload.results[0]!.url, "https://news.test/1");
  // 并行：中文链上的每个引擎都被调用，不再"第一家失败才换下一家"
  // （4 个搜索请求 + 百度 1 次 BAIDUID 预热请求 + 百度移动端解析 0 条时回落 PC 端 1 次 = 6）
  assert.equal(calls.length, 6);
  assert.ok(calls.some((c) => c.includes("so.com")));
  assert.ok(calls.some((c) => c.includes("quark.sm.cn")));
  assert.ok(calls.some((c) => c.includes("bing.com")));
  // 百度搜索前确实做了 BAIDUID 预热
  assert.ok(calls.some((c) => c === "https://m.baidu.com/"));
});

test("mergeHits：按相关性重排、按 URL 去重，不偏袒某一家引擎", () => {
  const attempts = [
    {
      provider: "so" as const,
      coverage: 0,
      ms: 1,
      hits: [
        { title: "旅游攻略", url: "https://a.example/x", snippet: "与问题无关" },
        { title: "张铁牛 旧闻", url: "https://c.example/1", snippet: "网友外号" },
      ],
    },
    {
      provider: "bing" as const,
      coverage: 0,
      ms: 1,
      hits: [
        { title: "张铁牛 是苹果新 CEO 的中文外号", url: "https://c.example/1", snippet: "John Ternus" },
        { title: "张铁牛 资料", url: "https://b.example/y", snippet: "John Ternus 资料" },
      ],
    },
  ];
  const merged = mergeHits(attempts, "张铁牛是谁", 2);
  assert.equal(merged[0]!.title, "张铁牛 是苹果新 CEO 的中文外号", "覆盖率高的条目应排最前");
  assert.equal(new Set(merged.map((m) => m.url)).size, merged.length, "同一 URL 只保留一条");
  assert.ok(merged.every((m) => m.url !== "https://a.example/x"));
});

test("web_search 支持强制指定 provider，不会偷偷换引擎", async () => {
  const calls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(SO_HTML, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  const tool = createWebSearchTool({ fetchImpl: fakeFetch, deepPages: [] });
  const registry = new ToolRegistry().register(tool);
  await registry.invoke(
    { id: "c1", name: "web_search", args: { query: "沙虫酸奶", provider: "so" } },
    { scope: new Scope({ allowedTools: ["web_search"] }), sessionId: "s", logger: () => {} },
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /so\.com/);
});

// ---------- .env 载入（让 npm run lingming 开箱即用） ----------

test(".env：解析引号/注释/export 前缀，且不覆盖已有环境变量", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lingming-env-"));
  await writeFile(
    join(dir, ".env"),
    [
      "# 注释行应被忽略",
      "",
      'DASHSCOPE_API_KEY="sk-from-file"',
      "export LINGMING_MODEL=qwen-plus",
      "BAD LINE WITHOUT EQUALS",
      "EMPTY=",
    ].join("\n"),
    "utf8",
  );

  // 环境变量里已有的键必须赢，否则「我明明 export 了」会变成最难查的问题
  const env: NodeJS.ProcessEnv = { LINGMING_MODEL: "from-shell" };
  const info = loadDotEnv(dir, env);

  assert.equal(env.DASHSCOPE_API_KEY, "sk-from-file"); // 引号被剥掉
  assert.equal(env.LINGMING_MODEL, "from-shell"); // 未被文件覆盖
  assert.deepEqual(info.applied, ["DASHSCOPE_API_KEY"]);
  assert.deepEqual(info.skipped, ["LINGMING_MODEL"]);
  assert.deepEqual(info.ignoredLines, [5, 6]); // 无等号行、空值行
});

test(".env：文件不存在时静默返回，不报错也不注入任何键", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lingming-env-empty-"));
  const env: NodeJS.ProcessEnv = {};
  const info = loadDotEnv(dir, env);
  assert.equal(info.file, undefined);
  assert.deepEqual(info.applied, []);
  assert.deepEqual(Object.keys(env), []);
});

// ---- memory 子命令 ----
test("memory：parseArgv 解析 mark-wrong / mark-correct / list", () => {
  const wrong = parseArgv(["memory", "mark-wrong", "--question", "喝大水 练薄肌 睡大觉", "--lesson", "首倡者是孙浩然"]);
  assert.equal(wrong.kind, "memory");
  if (wrong.kind === "memory") {
    assert.equal(wrong.operation.action, "mark-wrong");
    assert.equal(wrong.operation.question, "喝大水 练薄肌 睡大觉");
    assert.equal(wrong.operation.lesson, "首倡者是孙浩然");
  }

  const correct = parseArgv(["memory", "mark-correct", "--question", "赵泠 回答数"]);
  assert.equal(correct.kind, "memory");
  if (correct.kind === "memory") {
    assert.equal(correct.operation.action, "mark-correct");
    assert.equal(correct.operation.question, "赵泠 回答数");
  }

  const list = parseArgv(["memory", "list"]);
  assert.equal(list.kind, "memory");
  if (list.kind === "memory") assert.equal(list.operation.action, "list");

  // 无操作默认 list
  const bare = parseArgv(["memory"]);
  assert.equal(bare.kind, "memory");
  if (bare.kind === "memory") assert.equal(bare.operation.action, "list");

  // --help / help 显式展示 memory 专用帮助
  const help1 = parseArgv(["memory", "--help"]);
  assert.equal(help1.kind, "memory-help");
  const help2 = parseArgv(["memory", "help"]);
  assert.equal(help2.kind, "memory-help");
});

test("memory：mark-wrong 缺 question / lesson 抛 UsageError", () => {
  assert.throws(() => parseArgv(["memory", "mark-wrong", "--lesson", "x"]), UsageError);
  assert.throws(() => parseArgv(["memory", "mark-wrong", "--question", "q"]), UsageError);
});

test("memory：markWrong/markCorrect/listEntries 在隔离目录里写读", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lingming-memory-"));
  const prevDir = process.env.LINGMING_MEMORY_DIR;
  process.env.LINGMING_MEMORY_DIR = dir;
  try {
    const id = startTask("喝大水 练薄肌 睡大觉 最早提出者的学历");
    endTask(id, { answer: "邵艾伦", tools: ["web_search"] });

    markWrong("喝大水 练薄肌 睡大觉 最早提出者", "首倡者是孙浩然，不是邵艾伦");

    let entries = listEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].outcome, "wrong");
    assert.match(entries[0].lesson ?? "", /孙浩然/);

    // 标记答对后，错题状态被清除
    markCorrect("喝大水 练薄肌 睡大觉");
    entries = listEntries();
    assert.equal(entries[0].outcome, "correct");
  } finally {
    if (prevDir === undefined) delete process.env.LINGMING_MEMORY_DIR;
    else process.env.LINGMING_MEMORY_DIR = prevDir;
  }
});

// ---- Firecrawl 后端 ----
test("firecrawl：parseFirecrawlJson 解析 v2 data.web 结构", () => {
  const json = {
    success: true,
    data: {
      web: [
        { url: "https://example.com/a", title: "标题A", description: "摘要A" },
        { url: "https://example.com/b", title: "标题B", markdown: "正文B，没有 description" },
        { url: "bad-url", title: "无 http 前缀，应被丢弃", description: "x" },
        { url: "https://example.com/c", title: "", description: "空标题丢弃" },
      ],
    },
  };
  const hits = parseFirecrawlJson(json, 10);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, "标题A");
  assert.equal(hits[0].snippet, "摘要A");
  assert.equal(hits[1].snippet, "正文B，没有 description"); // 缺 description 退 markdown
});

test("firecrawl：parseFirecrawlJson 空/畸形输入返回空", () => {
  assert.equal(parseFirecrawlJson(null, 5).length, 0);
  assert.equal(parseFirecrawlJson({ data: { web: "not-array" } }, 5).length, 0);
  assert.equal(parseFirecrawlJson({}, 5).length, 0);
});

test("firecrawl：normalizeProvider 识别 firecrawl/fc", () => {
  assert.equal(normalizeProvider("firecrawl"), "firecrawl");
  assert.equal(normalizeProvider("fc"), "firecrawl");
});

test("firecrawl：默认关闭省额度，热梗/起源题也走 HTML 链，显式 provider 才启用", () => {
  // API 后端默认关闭（LINGMING_ENABLE_API_SEARCH 未设 1）：即使传了 key，
  // 热梗/起源题也只走免费 HTML 链（百度优先），不进 tavily/firecrawl
  const meme = resolveSearchChain({ query: "喝大水 练薄肌 睡大觉 是什么梗", apiKey: "tv-xxx", firecrawlKey: "fc-xxx" });
  assert.ok(!meme.includes("tavily"));
  assert.ok(!meme.includes("firecrawl"));
  assert.equal(meme[0], "baidu");

  // 起源题同理
  const origin = resolveSearchChain({ query: "喝大水 练薄肌 睡大觉 最早提出者", apiKey: "tv-xxx", firecrawlKey: "fc-xxx" });
  assert.ok(!origin.includes("tavily"));
  assert.ok(!origin.includes("firecrawl"));

  // 普通题：纯 HTML 链
  const general = resolveSearchChain({ query: "python asyncio 教程", apiKey: "tv-xxx", firecrawlKey: "fc-xxx" });
  assert.ok(!general.includes("tavily"));
  assert.ok(!general.includes("firecrawl"));

  // 显式指定 firecrawl：无论题型都只查它，不偷偷换（这是关闭状态下的唯一启用入口）
  const explicit = resolveSearchChain({ provider: "firecrawl", query: "x", firecrawlKey: "fc-xxx" });
  assert.deepEqual(explicit, ["firecrawl"]);
});
