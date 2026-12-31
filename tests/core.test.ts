import assert from "node:assert/strict";
import { after, test } from "node:test";
import { decodeHtmlBytes, extractHtmlTables, extractPaginationLinks } from "../src/tools/builtin/html";
import {
  OpenAICompatibleClient,
  PageCache,
  Scope,
  ScriptedLLM,
  Session,
  ToolRegistry,
  createFetchUrlTool,
  createWebReadTool,
  fetchUrlTool,
  runAgent,
  runAgentLoop,
  say,
  webTools,
} from "../src";
import type { ChatRequest, LLMClient, ToolDefinition } from "../src";
import { startMockSite, type MockSite } from "../examples/mock-site";
import { makeSimplePdf } from "./pdf-fixture";

let site: MockSite | undefined;

after(async () => {
  await site?.close();
});

async function getSite(): Promise<MockSite> {
  if (!site) site = await startMockSite();
  return site;
}

function baseScope(overrides: Partial<ConstructorParameters<typeof Scope>[0]> = {}): Scope {
  return new Scope({ maxTurns: 4, maxToolCalls: 4, maxOutputChars: 2000, toolTimeoutMs: 500, ...overrides });
}

function echoTool(seen?: string[]): ToolDefinition {
  return {
    name: "echo",
    description: "原样返回输入",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    run(input) {
      seen?.push(String(input.text));
      return { content: `echo:${String(input.text)}` };
    },
  };
}

function callTool(id: string, name: string, args: Record<string, unknown>) {
  return { role: "assistant" as const, content: "", toolCalls: [{ id, name, args }] };
}

test("没有工具调用时，loop 一轮结束并返回文本", async () => {
  const session = new Session();
  const registry = new ToolRegistry().register(echoTool());
  const llm = new ScriptedLLM([say("直接回答")]);

  const result = await runAgentLoop({ llm, registry, session, scope: baseScope() });

  assert.equal(result.status, "completed");
  assert.equal(result.text, "直接回答");
  assert.equal(result.turns, 1);
  assert.equal(result.toolCalls, 0);
});

test("工具结果按 tool_call_id 回填，且顺序为 assistant → tool", async () => {
  const seen: string[] = [];
  const session = new Session();
  const registry = new ToolRegistry().register(echoTool(seen));
  const llm = new ScriptedLLM([() => callTool("call_1", "echo", { text: "hi" }), say("收到")]);

  const result = await runAgentLoop({ llm, registry, session, scope: baseScope() });

  assert.equal(result.status, "completed");
  assert.deepEqual(seen, ["hi"]);
  const roles = session.messages.map((m) => m.role);
  assert.deepEqual(roles, ["assistant", "tool", "assistant"]);
  const toolMsg = session.messages[1]!;
  assert.equal(toolMsg.role, "tool");
  if (toolMsg.role === "tool") {
    assert.equal(toolMsg.toolCallId, "call_1");
    assert.equal(toolMsg.isError, false);
  }
  assert.equal(result.turns, 2);
});

test("未知工具不会抛异常，而是回填 isError 并继续对话", async () => {
  const session = new Session();
  const registry = new ToolRegistry().register(echoTool());
  const llm = new ScriptedLLM([() => callTool("c1", "missing_tool", {}), say("换个方法")]);

  const result = await runAgentLoop({ llm, registry, session, scope: baseScope() });

  assert.equal(result.status, "completed");
  const toolMsg = session.messages.find((m) => m.role === "tool");
  assert.ok(toolMsg && toolMsg.role === "tool" && toolMsg.isError);
  assert.match(toolMsg!.role === "tool" ? toolMsg!.content : "", /未知工具/);
});

test("scope 白名单拒绝时工具根本不执行", async () => {
  const seen: string[] = [];
  const session = new Session();
  const registry = new ToolRegistry().register(echoTool(seen));
  const llm = new ScriptedLLM([() => callTool("c1", "echo", { text: "blocked" }), say("跳过")]);

  const result = await runAgentLoop({
    llm,
    registry,
    session,
    scope: baseScope({ allowedTools: ["web_fetch"] }),
  });

  assert.deepEqual(seen, []);
  const denied = session.events.find((e) => e.type === "tool.note" && e.data.event === "rejected");
  assert.ok(denied, "应记录一次 rejected 事件");
  const toolMsg = session.messages.find((m) => m.role === "tool");
  assert.ok(toolMsg && toolMsg.role === "tool" && toolMsg.isError);
  assert.match(toolMsg!.role === "tool" ? toolMsg!.content : "", /不在白名单/);
  assert.equal(result.status, "completed");
});

test("轮次用尽时返回 max_turns", async () => {
  const session = new Session();
  const registry = new ToolRegistry().register(echoTool());
  const llm: LLMClient = {
    name: "always-tool",
    async chat() {
      return callTool(`c${Date.now()}`, "echo", { text: "again" });
    },
  };

  const result = await runAgentLoop({ llm, registry, session, scope: baseScope({ maxTurns: 3, maxToolCalls: 99 }) });

  assert.equal(result.status, "max_turns");
  assert.equal(result.turns, 3);
  assert.equal(result.toolCalls, 3);
});

test("工具调用预算用尽时返回 tool_budget", async () => {
  const session = new Session();
  const registry = new ToolRegistry().register(echoTool());
  const llm: LLMClient = {
    name: "two-calls",
    async chat() {
      return {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: `a${Date.now()}`, name: "echo", args: { text: "1" } },
          { id: `b${Date.now()}`, name: "echo", args: { text: "2" } },
        ],
      };
    },
  };

  const result = await runAgentLoop({ llm, registry, session, scope: baseScope({ maxTurns: 5, maxToolCalls: 1 }) });

  assert.equal(result.status, "tool_budget");
  assert.equal(result.toolCalls, 1);
  const budget = session.messages.find((m) => m.role === "tool" && m.content.includes("[budget]"));
  assert.ok(budget, "应有一条预算用尽的 tool 消息");
});

test("非法 JSON 参数回填可读错误，不执行工具", async () => {
  const seen: string[] = [];
  const session = new Session();
  const registry = new ToolRegistry().register(echoTool(seen));
  const llm = new ScriptedLLM([
    () => ({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "bad", name: "echo", args: {}, rawArgs: '{"text": "oops"' }],
    }),
    say("好的"),
  ]);

  await runAgentLoop({ llm, registry, session, scope: baseScope() });

  assert.deepEqual(seen, []);
  const toolMsg = session.messages.find((m) => m.role === "tool");
  assert.match(toolMsg!.role === "tool" ? toolMsg!.content : "", /invalid-json/);
});

test("工具超时会被拦截并标记为错误", async () => {
  const session = new Session();
  const registry = new ToolRegistry().register({
    name: "hang",
    description: "永不返回",
    parameters: { type: "object", properties: {} },
    run: () => new Promise(() => {}),
  });
  const llm = new ScriptedLLM([() => callTool("c1", "hang", {}), say("超时了")]);

  const result = await runAgentLoop({ llm, registry, session, scope: baseScope({ toolTimeoutMs: 50 }) });

  assert.equal(result.status, "completed");
  const toolMsg = session.messages.find((m) => m.role === "tool");
  assert.ok(toolMsg && toolMsg.role === "tool" && toolMsg.isError);
  assert.match(toolMsg!.role === "tool" ? toolMsg!.content : "", /超过 50ms/);
});

test("session.fork 复制消息但互不影响", () => {
  const parent = new Session();
  parent.append({ role: "user", content: "原始问题" });
  const child = parent.fork("换一条抓取路径");

  child.append({ role: "assistant", content: "子分支的回答", toolCalls: [] });

  assert.equal(parent.messages.length, 1);
  assert.equal(child.messages.length, 2);
  assert.equal(child.parentId, parent.id);
  assert.ok(child.events.some((e) => e.type === "session.fork"));
});

test("runAgent 自动注入 system prompt，且能统计事件", async () => {
  const { result, session } = await runAgent("你好", {
    role: "测试助手",
    llm: new ScriptedLLM([say("ok")]),
    tools: [echoTool()],
    scope: baseScope(),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.text, "ok");
  const sys = session.messages[0]!;
  assert.equal(sys.role, "system");
  assert.match(sys.content, /可用工具/);
  assert.match(sys.content, /echo/);
  assert.ok(session.events.some((e) => e.type === "session.start"));
  assert.ok(session.events.some((e) => e.type === "user.message"));
});

test("web_fetch 拒绝白名单外主机，且不出网", async () => {
  const s = await getSite();
  const session = new Session();
  const registry = new ToolRegistry().register(...webTools);
  const scope = Scope.crawler([new URL(s.baseUrl).hostname]);

  const msg = await registry.invoke(
    { id: "c1", name: "web_fetch", args: { url: "https://example.com/" } },
    { scope, sessionId: session.id, logger: () => {} },
  );

  assert.equal(msg.isError, true);
  assert.match(msg.content, /不在抓取白名单/);
});

test("web_fetch 用上下文里的 fetch：评测环境靠它走平台代理，直连会被判无法验证 HTTPS", async () => {
  const scope = new Scope({ allowedTools: ["web_fetch"] });
  const seen: string[] = [];
  const stub = (async (url: string) => {
    seen.push(String(url));
    return {
      ok: true,
      status: 200,
      url: String(url),
      headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
      arrayBuffer: async () => Buffer.from("<html><body><p>proxied-hello</p></body></html>"),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  const msg = await fetchUrlTool.run(
    { url: "https://example.com/" },
    { scope, sessionId: "s", logger: () => {}, fetch: stub },
  );
  assert.deepEqual(seen, ["https://example.com/"]);
  assert.match(msg.content, /proxied-hello/);
});

test("web_fetch 识别 PDF 并抽取文本层，缓存后可按段读取", async () => {
  const cache = new PageCache();
  const fetchTool = createFetchUrlTool(cache);
  const readTool = createWebReadTool(cache);
  const scope = new Scope({ allowedTools: ["web_fetch", "web_read"] });
  const pdf = makeSimplePdf(["Annual Report 2026", "Total Revenue 2025: 98765", "Net Profit 2026: 12345"]);
  let calls = 0;
  const stub = (async () => {
    calls += 1;
    return new Response(pdf as unknown as BodyInit, {
      status: 200,
      headers: { "content-type": "application/pdf" },
    });
  }) as unknown as typeof fetch;
  const ctx = { scope, sessionId: "s", logger: () => {}, fetch: stub };

  const first = await fetchTool.run({ url: "https://example.org/report.pdf" }, ctx);
  assert.equal(first.isError, false);
  const p1 = JSON.parse(first.content) as { isPdf: boolean; via: string; text: string; pdfPages: number };
  assert.equal(p1.isPdf, true);
  assert.equal(p1.via, "pdf");
  assert.equal(p1.pdfPages, 1);
  assert.match(p1.text, /Total Revenue 2025: 98765/);
  assert.match(p1.text, /Net Profit 2026: 12345/);

  const second = await fetchTool.run({ url: "https://example.org/report.pdf" }, ctx);
  assert.equal(calls, 1);
  assert.equal((JSON.parse(second.content) as { cached?: boolean }).cached, true);

  const read = await readTool.run({ url: "https://example.org/report.pdf", offset: 0, limit: 500 }, ctx);
  assert.equal(read.isError, false);
  assert.match(read.content, /98765/);
});

test("web_fetch 抓取首页成功，extract_links 能抽出站内链接", async () => {  const s = await getSite();
  const session = new Session();
  const registry = new ToolRegistry().register(...webTools);
  const scope = Scope.crawler([new URL(s.baseUrl).hostname]);

  const fetched = await registry.invoke(
    { id: "c1", name: "web_fetch", args: { url: s.baseUrl, raw: true } },
    { scope, sessionId: session.id, logger: () => {} },
  );
  assert.equal(fetched.isError, false);

  const payload = JSON.parse(fetched.content) as { html: string; status: number; bytes: number };
  assert.equal(payload.status, 200);
  assert.ok(payload.bytes > 0);

  const links = await registry.invoke(
    { id: "c2", name: "extract_links", args: { html: payload.html, baseUrl: s.baseUrl } },
    { scope, sessionId: session.id, logger: () => {} },
  );
  const parsed = JSON.parse(links.content) as { count: number; links: Array<{ url: string }> };
  assert.ok(parsed.count >= 3);
  assert.ok(parsed.links.every((l) => l.url.startsWith(s.baseUrl)));
});

test("web_fetch 默认只回填正文，不再把整页 HTML 塞给模型", async () => {
  const s = await getSite();
  const registry = new ToolRegistry().register(...webTools);
  const scope = Scope.crawler([new URL(s.baseUrl).hostname]);

  const fetched = await registry.invoke(
    { id: "c1", name: "web_fetch", args: { url: s.baseUrl } },
    { scope, sessionId: "s", logger: () => {} },
  );
  const payload = JSON.parse(fetched.content) as { text?: string; html?: string; chars?: number };
  assert.equal(typeof payload.text, "string");
  assert.equal(payload.html, undefined, "默认不应返回 HTML");
  assert.ok((payload.text ?? "").length > 0);
  assert.ok(!/<(div|script|style)\b/i.test(payload.text ?? ""), "正文里不该残留标签");
});

test("web_fetch 同 URL 复用缓存，web_read 可按 offset 分段读取全文", async () => {
  const cache = new PageCache();
  const fetchTool = createFetchUrlTool(cache);
  const readTool = createWebReadTool(cache);
  const scope = new Scope({ allowedTools: ["web_fetch", "web_read"] });
  const ctx = { scope, sessionId: "s", logger: () => {}, fetch: (async () => { throw new Error("unused"); }) as unknown as typeof fetch };
  let calls = 0;
  const htmlBody = `<html><body><p>${"甲".repeat(500)}【后半段关键字】</p></body></html>`;
  const stub = (async (url: string | URL) => {
    calls += 1;
    assert.equal(String(url), "https://example.org/long");
    return new Response(htmlBody, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as unknown as typeof fetch;

  const first = await fetchTool.run(
    { url: "https://example.org/long", maxBytes: 100 },
    { ...ctx, fetch: stub },
  );
  const p1 = JSON.parse(first.content) as {
    truncated: boolean;
    nextOffset: number;
    returnedChars: number;
    totalChars: number;
    readHint?: string;
  };
  assert.equal(calls, 1);
  assert.equal(p1.truncated, true);
  assert.equal(p1.nextOffset, 100);
  assert.equal(p1.returnedChars, 100);
  assert.ok(p1.totalChars > 500);
  assert.match(p1.readHint ?? "", /web_read/);

  // 同 URL 第二次抓取不重新出网，直接返回缓存
  const second = await fetchTool.run(
    { url: "https://example.org/long", maxBytes: 200 },
    { ...ctx, fetch: stub },
  );
  const p2 = JSON.parse(second.content) as { cached?: boolean; via: string };
  assert.equal(calls, 1);
  assert.equal(p2.cached, true);
  assert.equal(p2.via, "cache");

  const read = await readTool.run(
    { url: "https://example.org/long", offset: p1.nextOffset, limit: 5000 },
    ctx,
  );
  const r = JSON.parse(read.content) as { text: string; offset: number; totalChars: number };
  assert.equal(r.offset, 100);
  assert.ok(r.text.includes("【后半段关键字】"));

  const miss = await readTool.run({ url: "https://example.org/never" }, ctx);
  assert.equal(miss.isError, true);
});

test("web_fetch focus 从长文按关键词节选相关段落，并保留全文缓存供 web_read", async () => {
  const cache = new PageCache();
  const fetchTool = createFetchUrlTool(cache);
  const readTool = createWebReadTool(cache);
  const scope = new Scope({ allowedTools: ["web_fetch", "web_read"] });
  const htmlBody = [
    "<html><body>",
    `<p>开头背景${"甲".repeat(120)}</p>`,
    `<p>${"乙".repeat(420)}无关段落</p>`,
    `<p>2025年关键指标为 42.7%，同比增长 8.3%。${"丙".repeat(80)}</p>`,
    `<p>${"丁".repeat(420)}结尾段落</p>`,
    "</body></html>",
  ].join("\n\n");
  const stub = (async () => new Response(htmlBody, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  })) as unknown as typeof fetch;
  const ctx = { scope, sessionId: "s", logger: () => {}, fetch: stub };

  const res = await fetchTool.run(
    { url: "https://example.org/focus", maxBytes: 260, focus: "关键指标 42.7%" },
    ctx,
  );
  const payload = JSON.parse(res.content) as {
    excerpted?: boolean;
    text: string;
    returnedChars: number;
    truncated: boolean;
    nextOffset?: number;
    hint?: string;
  };
  assert.equal(payload.excerpted, true);
  assert.match(payload.text, /42\.7%/);
  assert.equal(payload.truncated, true);
  assert.equal(payload.nextOffset, undefined, "focus 节选不应给连续 nextOffset");
  assert.equal(typeof payload.hint, "string");
  assert.ok(payload.text.length <= 260);
  assert.equal(payload.returnedChars, payload.text.length);

  const read = await readTool.run({ url: "https://example.org/focus", offset: 0, limit: 5000 }, ctx);
  const full = JSON.parse(read.content) as { text: string };
  assert.match(full.text, /结尾段落/, "全文缓存应完整保留，可按顺序 web_read");
});

test("web_fetch urls 批量并行抓取、去重并分配预算", async () => {
  const fetchTool = createFetchUrlTool(new PageCache());
  const scope = new Scope({ allowedTools: ["web_fetch"] });
  const calls: string[] = [];
  const stub = (async (url: string | URL) => {
    const u = String(url);
    calls.push(u);
    const isA = u.endsWith("/a");
    return new Response(`<html><body><p>${isA ? "A页目标指标 100" : "B页目标指标 200"}</p></body></html>`, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as unknown as typeof fetch;
  const ctx = { scope, sessionId: "s", logger: () => {}, fetch: stub };

  const res = await fetchTool.run(
    {
      urls: ["https://example.org/a", "https://example.org/b", "https://example.org/a"],
      focus: "目标指标",
    },
    ctx,
  );
  const payload = JSON.parse(res.content) as {
    count: number;
    failed: number;
    pages: Array<{ url: string; ok: boolean; text?: string }>;
  };
  assert.equal(calls.length, 2, "重复 URL 应去重只抓一次");
  assert.equal(payload.count, 2);
  assert.equal(payload.failed, 0);
  assert.equal(payload.pages.length, 2);
  assert.equal(payload.pages[0]!.ok, true);
  assert.match(payload.pages[0]!.text ?? "", /100/);
  assert.match(payload.pages[1]!.text ?? "", /200/);

  const empty = await fetchTool.run({ urls: [] }, ctx);
  assert.equal(empty.isError, true);
  assert.match(empty.content, /urls/);
});

test("web_fetch 失败结果也会缓存，重复调用不再出网", async () => {
  const oldJina = process.env.LINGMING_DISABLE_JINA;
  const oldFc = process.env.LINGMING_FIRECRAWL_KEY;
  process.env.LINGMING_DISABLE_JINA = "1";
  delete process.env.LINGMING_FIRECRAWL_KEY;
  try {
    const cache = new PageCache();
    const tool = createFetchUrlTool(cache);
    const scope = new Scope({ allowedTools: ["web_fetch"] });
    let calls = 0;
    const stub = (async () => {
      calls += 1;
      return new Response("<html><body>人机校验，请完成安全验证</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;
    const ctx = { scope, sessionId: "s", logger: () => {}, fetch: stub };
    const first = await tool.run({ url: "https://blocked.example/page" }, ctx);
    const p1 = JSON.parse(first.content) as { blocked?: boolean };
    assert.equal(p1.blocked, true);
    assert.equal(calls, 1);

    const second = await tool.run({ url: "https://blocked.example/page" }, ctx);
    const p2 = JSON.parse(second.content) as { blocked?: boolean; cached?: boolean; hint?: string };
    assert.equal(calls, 1);
    assert.equal(p2.blocked, true);
    assert.equal(p2.cached, true);
    assert.match(p2.hint ?? "", /不再重复出网/);
  } finally {
    if (oldJina === undefined) delete process.env.LINGMING_DISABLE_JINA;
    else process.env.LINGMING_DISABLE_JINA = oldJina;
    if (oldFc === undefined) delete process.env.LINGMING_FIRECRAWL_KEY;
    else process.env.LINGMING_FIRECRAWL_KEY = oldFc;
  }
});

test("web_fetch 显式开启隐式 Firecrawl 渲染时遇到验证页自动走 Firecrawl，失败后走 Jina Reader 兜底", async () => {
  const oldJina = process.env.LINGMING_DISABLE_JINA;
  const oldFc = process.env.LINGMING_FIRECRAWL_KEY;
  const oldEnable = process.env.LINGMING_ENABLE_FIRECRAWL_RENDER;
  delete process.env.LINGMING_DISABLE_JINA;
  process.env.LINGMING_FIRECRAWL_KEY = "fc-test-key";
  process.env.LINGMING_ENABLE_FIRECRAWL_RENDER = "1";
  try {
    const blockedHtml = "<html><body>安全验证，请完成人机校验</body></html>";
    const scope = new Scope({ allowedTools: ["web_fetch"] });
    const seenFc: string[] = [];
    const stubFc = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      seenFc.push(u);
      if (u.includes("api.firecrawl.dev")) {
        assert.match(String(init?.body ?? ""), /"waitFor":1500/);
        return new Response(JSON.stringify({ data: { markdown: "# 渲染结果\n关键数据 42" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(blockedHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;
    const fcTool = createFetchUrlTool(new PageCache());
    const out = await fcTool.run(
      { url: "https://blocked.example/a" },
      { scope, sessionId: "s", logger: () => {}, fetch: stubFc },
    );
    const parsed = JSON.parse(out.content) as { via?: string; text?: string };
    assert.equal(parsed.via, "render");
    assert.match(parsed.text ?? "", /关键数据 42/);
    assert.deepEqual(seenFc, ["https://blocked.example/a", "https://api.firecrawl.dev/v2/scrape"]);

    delete process.env.LINGMING_FIRECRAWL_KEY;
    const seenJina: string[] = [];
    const stubJina = (async (url: string | URL) => {
      const u = String(url);
      seenJina.push(u);
      if (u.startsWith("https://r.jina.ai/")) {
        return new Response("Jina 提取的正文", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response(blockedHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;
    const jinaTool = createFetchUrlTool(new PageCache());
    const out2 = await jinaTool.run(
      { url: "https://blocked.example/b" },
      { scope, sessionId: "s", logger: () => {}, fetch: stubJina },
    );
    const parsed2 = JSON.parse(out2.content) as { via?: string; text?: string };
    assert.equal(parsed2.via, "jina");
    assert.match(parsed2.text ?? "", /Jina 提取的正文/);
    assert.deepEqual(seenJina, ["https://blocked.example/b", "https://r.jina.ai/https://blocked.example/b"]);
  } finally {
    if (oldJina === undefined) delete process.env.LINGMING_DISABLE_JINA;
    else process.env.LINGMING_DISABLE_JINA = oldJina;
    if (oldFc === undefined) delete process.env.LINGMING_FIRECRAWL_KEY;
    else process.env.LINGMING_FIRECRAWL_KEY = oldFc;
    if (oldEnable === undefined) delete process.env.LINGMING_ENABLE_FIRECRAWL_RENDER;
    else process.env.LINGMING_ENABLE_FIRECRAWL_RENDER = oldEnable;
  }
});

test("web_fetch 默认关闭隐式 Firecrawl 渲染，验证页只走 Jina 兜底，不偷偷扣 Firecrawl 额度", async () => {
  const oldJina = process.env.LINGMING_DISABLE_JINA;
  const oldFc = process.env.LINGMING_FIRECRAWL_KEY;
  const oldEnable = process.env.LINGMING_ENABLE_FIRECRAWL_RENDER;
  delete process.env.LINGMING_DISABLE_JINA;
  process.env.LINGMING_FIRECRAWL_KEY = "fc-test-key";
  delete process.env.LINGMING_ENABLE_FIRECRAWL_RENDER;
  try {
    const blockedHtml = "<html><body>安全验证，请完成人机校验</body></html>";
    const seen: string[] = [];
    const stub = (async (url: string | URL) => {
      const u = String(url);
      seen.push(u);
      if (u.startsWith("https://r.jina.ai/")) {
        return new Response("Jina 提取的正文", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response(blockedHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;
    const scope = new Scope({ allowedTools: ["web_fetch"] });
    const out = await createFetchUrlTool(new PageCache()).run(
      { url: "https://blocked.example/c" },
      { scope, sessionId: "s", logger: () => {}, fetch: stub },
    );
    const parsed = JSON.parse(out.content) as { via?: string };
    assert.equal(parsed.via, "jina");
    assert.equal(seen.some((u) => u.includes("api.firecrawl.dev")), false);
  } finally {
    if (oldJina === undefined) delete process.env.LINGMING_DISABLE_JINA;
    else process.env.LINGMING_DISABLE_JINA = oldJina;
    if (oldFc === undefined) delete process.env.LINGMING_FIRECRAWL_KEY;
    else process.env.LINGMING_FIRECRAWL_KEY = oldFc;
    if (oldEnable === undefined) delete process.env.LINGMING_ENABLE_FIRECRAWL_RENDER;
    else process.env.LINGMING_ENABLE_FIRECRAWL_RENDER = oldEnable;
  }
});

test("web_fetch 直连被拦截时回退 Tavily Extract，并在额度/凭据错误时轮换下一个 key", async () => {
  const blockedHtml = "<html><body>安全验证，请完成人机校验</body></html>";
  const seenAuth: string[] = [];
  const seenUrls: string[] = [];
  const stub = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    seenUrls.push(u);
    if (u === "https://api.tavily.com/extract") {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenAuth.push(auth);
      assert.match(String(init?.body ?? ""), /"extract_depth":"advanced"/);
      if (auth === "Bearer tvly-first") {
        return new Response(JSON.stringify({ error: "quota" }), { status: 432 });
      }
      return new Response(JSON.stringify({ results: [{ raw_content: "# Tavily 提取正文\n关键数字 98765" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(blockedHtml, {
      status: 403,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as unknown as typeof fetch;
  const scope = new Scope({ allowedTools: ["web_fetch"] });
  const out = await createFetchUrlTool(new PageCache(), { tavilyKeys: ["tvly-first", "tvly-second"] }).run(
    { url: "https://blocked.example/tavily" },
    { scope, sessionId: "s", logger: () => {}, fetch: stub },
  );
  const parsed = JSON.parse(out.content) as { via?: string; text?: string };
  assert.equal(parsed.via, "tavily");
  assert.match(parsed.text ?? "", /关键数字 98765/);
  assert.deepEqual(seenAuth, ["Bearer tvly-first", "Bearer tvly-second"]);
  assert.equal(seenUrls.some((u) => u.includes("r.jina.ai")), false, "Tavily 成功后不应再消耗 Jina");
});

test("web_fetch 遇到 404/410 不调用 Tavily Extract 兜底", async () => {
  const seen: string[] = [];
  const stub = (async (url: string | URL) => {
    const u = String(url);
    seen.push(u);
    return new Response("<html><body>安全验证，请完成人机校验</body></html>", {
      status: 404,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as unknown as typeof fetch;
  const scope = new Scope({ allowedTools: ["web_fetch"] });
  const out = await createFetchUrlTool(new PageCache(), { tavilyKeys: ["tvly-test"] }).run(
    { url: "https://gone.example/x" },
    { scope, sessionId: "s", logger: () => {}, fetch: stub },
  );
  assert.equal(out.isError, true);
  assert.deepEqual(seen, ["https://gone.example/x"]);
});

test("web_fetch 显式配置 DeepSeek tools key 时优先走 DeepSeek fetch 兜底", async () => {
  const seen: string[] = [];
  let seenAuth = "";
  let seenBody = "";
  const stub = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    seen.push(u);
    if (u === "https://api.deepseek.com/v1/tools/fetch") {
      seenAuth = new Headers(init?.headers).get("authorization") ?? "";
      seenBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ title: "t", url: "https://blocked.example/ds", content: "# DeepSeek 正文\n关键数字 24680" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("<html><body>安全验证，请完成人机校验</body></html>", {
      status: 403,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as unknown as typeof fetch;
  const scope = new Scope({ allowedTools: ["web_fetch"] });
  const out = await createFetchUrlTool(new PageCache(), {
    deepseekKey: "ds-test",
    tavilyKeys: ["tvly-test"],
  }).run(
    { url: "https://blocked.example/ds" },
    { scope, sessionId: "s", logger: () => {}, fetch: stub },
  );
  const parsed = JSON.parse(out.content) as { via?: string; text?: string };
  assert.equal(parsed.via, "deepseek");
  assert.match(parsed.text ?? "", /关键数字 24680/);
  assert.equal(seenAuth, "Bearer ds-test");
  assert.match(seenBody, /"url":"https:\/\/blocked\.example\/ds"/);
  assert.equal(seen.some((u) => u.includes("api.tavily.com")), false, "DeepSeek 成功后不应再消耗 Tavily 额度");
});

test("HTML 解码兼容 GBK，并能抽取 Markdown 表格与分页链接", () => {
  // GBK 编码的“你好，世界”
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7]);
  assert.equal(decodeHtmlBytes(gbk, "text/html; charset=gbk"), "你好，世界");
  const metaGbk = Buffer.concat([
    Buffer.from('<html><head><meta charset="gb2312"></head><body>'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
    Buffer.from("</body></html>"),
  ]);
  assert.match(decodeHtmlBytes(metaGbk), /<body>中文<\/body>/);

  const html = `
    <table>
      <tr><th>年份</th><th>题目</th><th>作者</th></tr>
      <tr><td>2024</td><td>测试 | 论文</td><td>张三</td></tr>
      <tr><td>2023</td><td>另一篇</td><td>李四</td></tr>
    </table>
    <table><tr><td>单列</td></tr><tr><td>忽略</td></tr></table>
    <a rel="next" href="/list?page=2">下一页</a>
    <a href="/list?page=3">3</a>
    <a href="/about">关于</a>
  `;
  const tables = extractHtmlTables(html);
  assert.equal(tables.length, 1);
  assert.match(tables[0]!, /\| 年份 \| 题目 \| 作者 \|/);
  assert.match(tables[0]!, /测试 \\\| 论文/);
  const pages = extractPaginationLinks(html, "https://example.org/list?page=1");
  assert.deepEqual(
    pages.map((p) => p.url),
    ["https://example.org/list?page=2", "https://example.org/list?page=3"],
  );
});

test("web_fetch 不缓存 5xx 临时失败，后续重试可以恢复", async () => {
  const oldJina = process.env.LINGMING_DISABLE_JINA;
  const oldFc = process.env.LINGMING_FIRECRAWL_KEY;
  process.env.LINGMING_DISABLE_JINA = "1";
  delete process.env.LINGMING_FIRECRAWL_KEY;
  try {
    const cache = new PageCache();
    const tool = createFetchUrlTool(cache);
    const scope = new Scope({ allowedTools: ["web_fetch"] });
    let calls = 0;
    const stub = (async () => {
      calls += 1;
      if (calls === 1) return new Response("server error", { status: 500 });
      return new Response("<html><body><p>恢复后的正文内容</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;
    const ctx = { scope, sessionId: "s", logger: () => {}, fetch: stub };
    const first = await tool.run({ url: "https://example.org/flaky" }, ctx);
    assert.equal(first.isError, true);
    assert.equal(calls, 1);
    const second = await tool.run({ url: "https://example.org/flaky" }, ctx);
    const p = JSON.parse(second.content) as { text?: string; cached?: boolean };
    assert.equal(calls, 2);
    assert.equal(p.cached, undefined);
    assert.match(p.text ?? "", /恢复后的正文内容/);
  } finally {
    if (oldJina === undefined) delete process.env.LINGMING_DISABLE_JINA;
    else process.env.LINGMING_DISABLE_JINA = oldJina;
    if (oldFc === undefined) delete process.env.LINGMING_FIRECRAWL_KEY;
    else process.env.LINGMING_FIRECRAWL_KEY = oldFc;
  }
});

test("extract_links 能补全相对路径并跳过 javascript: 伪协议", () => {
  const tool = webTools.find((t) => t.name === "extract_links")!;
  const html = `
    <a href="/a">A</a>
    <a href="b.html">B</a>
    <a href="javascript:void(0)">JS</a>
    <a href="/a">A-dup</a>`;
  const out = tool.run({ html, baseUrl: "https://example.com/dir/" }, {} as never) as { content: string };
  const parsed = JSON.parse(out.content) as { count: number; links: Array<{ url: string }> };
  assert.equal(parsed.count, 2);
  assert.ok(parsed.links.some((l) => l.url === "https://example.com/a"));
  assert.ok(parsed.links.some((l) => l.url === "https://example.com/dir/b.html"));
});

test("工具输出超过 maxOutputChars 会被截断", async () => {
  const session = new Session();
  const registry = new ToolRegistry().register({
    name: "big",
    description: "返回大数据",
    parameters: { type: "object", properties: {} },
    run: () => ({ content: "x".repeat(500) }),
  });
  const scope = baseScope({ maxOutputChars: 100 });

  const msg = await registry.invoke(
    { id: "c1", name: "big", args: {} },
    { scope, sessionId: session.id, logger: () => {} },
  );

  assert.ok(msg.content.length <= 100);
  assert.ok(msg.content.length < 200);
  assert.match(msg.content, /已截断/);
});

test("ScriptedLLM 的请求里能拿到完整消息流", async () => {
  const seen: string[] = [];
  const session = new Session();
  session.append({ role: "user", content: "抓取首页" });
  const registry = new ToolRegistry();
  const llm = new ScriptedLLM([
    (req: ChatRequest) => {
      seen.push(req.messages.map((m) => m.role).join(">"));
      return say("done");
    },
  ]);
  await runAgentLoop({ llm, registry, session, scope: baseScope() });
  assert.deepEqual(seen, ["user"]);
});

// ===== 真实模型适配器：注入 fetch 做离线验证，全程不发外网 =====

function wireResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function toolCallReply(argumentsText: string): Response {
  return wireResponse({
    choices: [
      {
        message: {
          content: "",
          tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: argumentsText } }],
        },
      },
    ],
  });
}

test("OpenAICompatibleClient 端点拼接正确，并能解析 tool_calls 与 usage", async () => {
  let seenUrl = "";
  const client = new OpenAICompatibleClient({
    apiKey: "test-key",
    baseUrl: "https://api.example.test/v1/",
    fetchImpl: async (url) => {
      seenUrl = String(url);
      return wireResponse({
        choices: [
          {
            message: {
              content: "",
              tool_calls: [
                { id: "c1", type: "function", function: { name: "echo", arguments: '{"text":"hi"}' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    },
  });

  const msg = await client.chat({ messages: [], tools: [] });

  assert.equal(seenUrl, "https://api.example.test/v1/chat/completions");
  assert.equal(msg.toolCalls.length, 1);
  assert.equal(msg.toolCalls[0]!.name, "echo");
  assert.deepEqual(msg.toolCalls[0]!.args, { text: "hi" });
  assert.equal(msg.usage?.totalTokens, 15);
});

test("模型给出数组形式的 arguments 时不会被当成参数对象", async () => {
  const client = new OpenAICompatibleClient({
    apiKey: "test-key",
    fetchImpl: async () => toolCallReply("[1,2]"),
  });

  const msg = await client.chat({ messages: [], tools: [] });

  assert.equal(Array.isArray(msg.toolCalls[0]!.args), false);
  assert.deepEqual(msg.toolCalls[0]!.args, {});
});

test("模型给出非法 JSON 参数时保留原文，交给 loop 回填可读错误", async () => {
  const client = new OpenAICompatibleClient({
    apiKey: "test-key",
    fetchImpl: async () => toolCallReply('{"text": "oops"'),
  });

  const msg = await client.chat({ messages: [], tools: [] });

  assert.equal(msg.toolCalls[0]!.rawArgs, '{"text": "oops"');
});

test("LLM 返回非 2xx 时错误里带上状态码与响应体", async () => {
  const client = new OpenAICompatibleClient({
    apiKey: "test-key",
    fetchImpl: async () =>
      wireResponse("rate limited", { status: 429, statusText: "Too Many Requests" }),
  });

  await assert.rejects(() => client.chat({ messages: [], tools: [] }), /429.*rate limited/);
});

test("OpenAICompatibleClient 在 signal 已取消时直接退出，不发出请求", async () => {
  let called = 0;
  const controller = new AbortController();
  controller.abort();
  const client = new OpenAICompatibleClient({
    apiKey: "test-key",
    fetchImpl: async () => {
      called += 1;
      return wireResponse("ok");
    },
  });

  await assert.rejects(() => client.chat({ messages: [], tools: [], signal: controller.signal }), /已取消/);
  assert.equal(called, 0);
});

test("loop 因外部取消中止时返回 aborted 并保留已有文本", async () => {
  const controller = new AbortController();
  const session = new Session();
  const registry = new ToolRegistry().register({
    name: "echo",
    description: "取消信号",
    parameters: { type: "object", properties: {} },
    run() {
      controller.abort();
      return { content: "ok" };
    },
  });
  let calls = 0;
  const llm: LLMClient = {
    name: "abort-test",
    async chat() {
      calls += 1;
      return {
        role: "assistant",
        content: "已有答案",
        toolCalls: [{ id: "c1", name: "echo", args: {} }],
      };
    },
  };

  const result = await runAgentLoop({ llm, registry, session, scope: baseScope(), signal: controller.signal });

  assert.equal(result.status, "aborted");
  assert.equal(result.text, "已有答案");
  assert.equal(calls, 1);
});

test("requireToolCall 提示只列出实际注册的工具", async () => {
  const session = new Session();
  const registry = new ToolRegistry().register(echoTool());
  const llm = new ScriptedLLM([say("先答"), say("再答")]);

  const result = await runAgentLoop({ llm, registry, session, scope: baseScope(), requireToolCall: true });

  assert.equal(result.status, "completed");
  const reminder = session.messages.find(
    (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("可用工具"),
  );
  if (!reminder || typeof reminder.content !== "string") throw new Error("missing tool reminder");
  assert.match(reminder.content, /echo/);
  assert.doesNotMatch(reminder.content, /web_fetch/);
});
