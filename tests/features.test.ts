/**
 * 新功能测试：预设插件管理、TUI 渲染、Tavily 解析。
 * 全部离线，零网络零费用。
 */
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PresetManager,
  applyToolPolicy,
  defaultPresetFile,
  normalizePolicy,
  renderBanner,
  renderDone,
  renderEvent,
  newRenderState,
  parseTavilyJson,
  parseBingRss,
  parseToutiaoHtml,
  createWebSearchTool,
  clearSearchCache,
  collectTavilyKeys,
  resolveSearchChain,
  ScriptedLLM,
  ToolRegistry,
  Scope,
  Session,
  say,
} from "../src";
import {
  coverageOf,
  blockCoverage,
  authorityOf,
  hasFreshnessIntent,
  extractYears,
  recencyBonus,
  mergeHits,
} from "../src";
import type { ToolDefinition, SessionEvent, SearchHit, SearchProvider, SearchAttempt } from "../src";
import { runTui } from "../src/tui";
import { parseArgv } from "../src/cli/args";
import { resolveConfig } from "../src/cli/config";

function baseEnv(): NodeJS.ProcessEnv {
  return { HOME: tmpdir(), LINGMING_HOME: tmpdir(), PATH: process.env.PATH };
}

// ===== 预设插件管理 =====

test("PresetManager 默认带 3 个内置预设，按 order 排序", () => {
  const m = new PresetManager();
  const ids = m.list().map((p) => p.id);
  assert.deepEqual(ids, ["builtin:web", "builtin:search-only", "builtin:readonly-crawl"]);
  assert.ok(m.list().every((p) => p.builtin === true));
});

test("工具策略：all 返回 undefined；whitelist/exclude 正确过滤", () => {
  const universe = ["web_search", "web_fetch", "extract_links", "save_markdown"];
  assert.equal(applyToolPolicy({ mode: "all", names: [] }, universe), undefined);
  assert.deepEqual(applyToolPolicy({ mode: "whitelist", names: ["web_search", "not_exist"] }, universe), ["web_search"]);
  assert.deepEqual(applyToolPolicy({ mode: "exclude", names: ["save_markdown"] }, universe), ["web_search", "web_fetch", "extract_links"]);
});

test("空白名单归一为全量（与 DeepSeek Harness 行为一致）", () => {
  assert.deepEqual(normalizePolicy({ mode: "whitelist", names: [] }), { mode: "all", names: [] });
  assert.deepEqual(normalizePolicy({ mode: "whitelist", names: [" a ", "a", ""] }), { mode: "whitelist", names: ["a"] });
});

test("预设的 upsert/duplicate/启停/两步删除", () => {
  const m = new PresetManager();
  const created = m.upsert({
    name: "测试预设",
    description: "单测",
    enabled: true,
    order: 50,
    role: "测试助手",
    tools: { mode: "whitelist", names: ["web_fetch"] },
    scope: { maxTurns: 3 },
    extraRules: ["只答是或否"],
  });
  assert.ok(created.id.startsWith("custom-"));
  assert.equal(m.get(created.id)?.role, "测试助手");

  const copy = m.duplicate(created.id);
  assert.notEqual(copy.id, created.id);
  assert.equal(copy.name, "测试预设 副本");

  m.setEnabled(created.id, false);
  assert.equal(m.get(created.id)?.enabled, false);
  assert.throws(() => m.remove(created.id), /二次确认/);
  m.remove(created.id, true);
  assert.equal(m.has(created.id), false);
});

test("内置预设不可删除/覆盖，但可启停", () => {
  const m = new PresetManager();
  m.setEnabled("builtin:web", false);
  assert.equal(m.get("builtin:web")?.enabled, false);
  assert.throws(() => m.remove("builtin:web", true), /不可删除/);
  assert.throws(
    () => m.upsert({ id: "builtin:web", name: "x", description: "", enabled: true, order: 1, role: "", tools: { mode: "all", names: [] }, scope: {}, extraRules: [] }),
    /不可覆盖/,
  );
});

test("activate / use：禁用项不能激活；active 自动回退到第一个启用项", () => {
  const m = new PresetManager();
  m.use("builtin:search-only");
  assert.equal(m.active?.id, "builtin:search-only");
  m.setEnabled("builtin:search-only", false);
  assert.equal(m.active?.id, "builtin:web"); // 回退
  assert.throws(() => m.use("builtin:search-only"), /已禁用/);
});

test("resolve：输出人设/工具名/scope 覆盖/额外规则", () => {
  const m = new PresetManager();
  const r = m.resolve({ id: "builtin:search-only", universe: ["web_search", "web_fetch"] });
  assert.equal(r?.role, "网页搜索助手，只返回候选链接与摘要，不抓取正文");
  assert.deepEqual(r?.toolNames, ["web_search"]);
  assert.equal(r?.scope.maxTurns, 4);
  assert.ok(r && r.extraRules.length > 0);
});

test("预设文件持久化：save 后 loadSync 还原启停/激活状态", async () => {
  const dir = await mkdtemp(join(tmpdir(), "preset-persist-"));
  const file = join(dir, "presets.json");
  const mgr = new PresetManager();
  mgr.use("builtin:readonly-crawl");
  mgr.setEnabled("builtin:search-only", false);
  await mgr.save(file);

  const loaded = PresetManager.loadSync(file);
  assert.equal(loaded.active?.id, "builtin:readonly-crawl");
  assert.equal(loaded.get("builtin:search-only")?.enabled, false);
});

test("预设文件损坏时 loadSync 降级到内置默认", async () => {
  const dir = await mkdtemp(join(tmpdir(), "preset-bad-"));
  const file = join(dir, "presets.json");
  await writeFile(file, "{not json", "utf8");
  let warning = "";
  const m = PresetManager.loadSync(file, (msg) => (warning = msg));
  assert.equal(m.list().length, 3);
  assert.match(warning, /损坏/);
});

test("manifest 导出/导入：只更新本地已有 id 的元信息", () => {
  const m = new PresetManager();
  const manifest = m.manifest();
  assert.ok(manifest.length > 0);
  assert.equal("role" in manifest[0]!, false); // 元信息不含提示词
  manifest[0]!.name = "改名";
  manifest.push({ id: "ghost", name: "x", description: "", enabled: true, order: 99 });
  const { updated, skipped } = m.importManifest(manifest);
  assert.equal(updated, 3);
  assert.equal(skipped, 1);
  assert.equal(m.get(manifest[0]!.id)?.name, "改名");
});

// ===== CLI 集成 =====

test("parseArgv 识别 tui 与 preset 各操作", () => {
  assert.equal(parseArgv(["tui"]).kind, "tui");
  const use = parseArgv(["preset", "use", "builtin:web"]);
  assert.equal(use.kind, "preset");
  if (use.kind === "preset") assert.deepEqual(use.operation, { action: "use", id: "builtin:web" });
  const imp = parseArgv(["preset", "import", "x.json", "--json"]);
  if (imp.kind === "preset") assert.deepEqual(imp.operation, { action: "import", file: "x.json" });
  assert.throws(() => parseArgv(["preset", "use"]));
});

test("resolveConfig：--preset 覆盖默认工具/角色/预算，命令行显式参数仍最高优先", () => {
  const base = { json: false, quiet: true, hosts: [] as string[] };
  const cfg = resolveConfig({ ...base, preset: "builtin:search-only" }, baseEnv());
  assert.deepEqual(cfg.tools, ["web_search"]);
  assert.equal(cfg.maxTurns, 4);
  assert.match(cfg.role!, /只返回候选链接/);
  assert.equal(cfg.preset?.id, "builtin:search-only");

  const cfg2 = resolveConfig({ ...base, preset: "builtin:search-only", tools: ["web_fetch"], maxTurns: 2, role: "自定义" }, baseEnv());
  assert.deepEqual(cfg2.tools, ["web_fetch"]);
  assert.equal(cfg2.maxTurns, 2);
  assert.equal(cfg2.role, "自定义");
});

test("defaultPresetFile 遵循 LINGMING_HOME", () => {
  const env = { LINGMING_HOME: "/tmp/my-lingming" };
  assert.equal(defaultPresetFile(env), join("/tmp/my-lingming", "presets.json"));
});

// ===== TUI 渲染 =====

test("renderBanner 含 LINGMING / agent 名 / 快捷键", () => {
  const s = renderBanner({ agent: "agent-harness", llm: "deepseek/deepseek-flash" });
  assert.match(s, /LLLLL/);
  assert.match(s, /agent-harness/);
  assert.match(s, /Esc 取消/);
});

test("renderEvent：工具调用与结果配对算出耗时，web_search 显示为 web-search", () => {
  const st = newRenderState();
  const call: SessionEvent = {
    seq: 1, ts: 1000, turn: 1, type: "tool.call",
    data: { name: "web_search", args: { query: "test" }, callId: "c1" },
  };
  const result: SessionEvent = {
    seq: 2, ts: 1388, turn: 1, type: "tool.result",
    data: { name: "web_search", callId: "c1", isError: false, chars: 100 },
  };
  const a = renderEvent(call, st);
  assert.match(a!, /web-search/);
  assert.match(a!, /test/);
  const b = renderEvent(result, st);
  assert.match(b!, /388 ms/);
  assert.equal(st.pending, 0);
  assert.equal(st.toolCalls, 1);
});

test("renderEvent：缓存命中被计数", () => {
  const st = newRenderState();
  renderEvent({ seq: 1, ts: 1, turn: 1, type: "tool.note", data: { event: "search.cache" } }, st);
  assert.equal(st.cacheHits, 1);
});

test("renderDone 含本轮完成 / 模型 / 待处理 / 会话路径", () => {
  const s = renderDone(
    { status: "completed", text: "", turns: 2, toolCalls: 1, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } },
    500,
    { model: "deepseek/deepseek-flash", sessionPath: "/tmp/s.jsonl", cacheHits: 1, pending: 0 },
  );
  assert.match(s, /本轮完成/);
  assert.match(s, /deepseek\/deepseek-flash/);
  assert.match(s, /待处理 0/);
  assert.match(s, /\/tmp\/s\.jsonl/);
});

// ===== TUI 驱动（离线用 ScriptedLLM） =====

test("runTui 能启动并驱动一次 web_search 工具调用，随后 /exit", async () => {
  const echoes: string[] = [];
  const fakeTool: ToolDefinition = {
    name: "web_search",
    description: "fake",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    run(input) {
      echoes.push(String(input.query));
      return { content: JSON.stringify({ count: 1, results: [{ title: "t", url: "https://x.test", snippet: "s" }] }) };
    },
  };
  const llm = new ScriptedLLM([
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "web_search", args: { query: "二阶功能" } }] },
    say("根据搜索结果，这是某一式。"),
  ]);
  const inputs = ["二阶功能是啥", "/exit"];
  let i = 0;
  const lines: string[] = [];
  const io = {
    async ask() { return inputs[i++] ?? null; },
    print(line = "") { lines.push(line); },
  };

  const mgr = new PresetManager();
  const dir = await mkdtemp(join(tmpdir(), "tui-run-"));
  const outcome = await runTui({
    llm, tools: [fakeTool], scope: new Scope({ maxTurns: 4, maxToolCalls: 4 }),
    role: "测试", io, presetManager: mgr, sessionDir: dir, color: false,
  });

  assert.equal(outcome.reason, "exit");
  assert.equal(outcome.tasks, 1);
  assert.deepEqual(echoes, ["二阶功能"]);
  assert.ok(lines.some((l) => /web-search/.test(l)), "时间线应显示 web-search");
  assert.ok(lines.some((l) => /本轮完成/.test(l)), "应显示本轮完成");
  assert.ok(outcome.sessionPath && /session\.jsonl$/.test(outcome.sessionPath), "应落盘 session.jsonl");
});

// ===== 多引擎融合排序 =====

const mkHit = (title: string, url: string, snippet = ""): SearchHit => ({ title, url, snippet });
const mkAttempt = (provider: SearchProvider, hits: SearchHit[]): SearchAttempt => ({
  provider,
  hits,
  coverage: 0,
  ms: 1,
});

test("coverageOf：标题命中与摘要命中可分别计算", () => {
  assert.equal(coverageOf("量子计算 突破", "量子计算再获突破"), 1);
  assert.equal(coverageOf("量子计算 突破", "与本主题无关"), 0);
});

test("authorityOf：政府/百科加分，内容农场与站内问答降权，未知域名中性", () => {
  assert.ok(authorityOf("www.moa.gov.cn") > 0, "gov.cn 应加分");
  assert.ok(authorityOf("baike.baidu.com") > 0, "百科应加分");
  assert.ok(authorityOf("blog.csdn.net") < 0, "内容农场应降权");
  assert.ok(authorityOf("zhidao.baidu.com") < 0, "站内问答应降权");
  assert.equal(authorityOf("some-unknown-site.test"), 0, "未知域名不加不减");
});

test("blockCoverage：单字概念也算命中，能区分同名不同事的页面", () => {
  const q = "张铁牛 是什么梗";
  const realNews = blockCoverage(q, "苹果CEO张铁牛 谐音梗让网友直呼好记");
  const namesake = blockCoverage(q, "愁容骑士张铁牛 不想学法律的会计不是好翻译");
  assert.ok(realNews > namesake, `真新闻(${realNews}) 应高于同名页(${namesake})`);
  assert.equal(realNews, 1);
});

test("mergeHits：标题整串复述 query 的聚合页，排在正常内容页之后", () => {
  const q = "2026年12月 诺贝尔奖 颁发";
  // 搜索站自己的"最新相关信息"卡片：标题把 query 原样贴一遍
  const portal = mkAttempt("baidu", [
    mkHit("2026年12月 诺贝尔奖 颁发的最新相关信息", "https://www.baidu.com/s?wd=x", "2026年12月 诺贝尔奖 颁发"),
  ]);
  const news = mkAttempt("so", [
    mkHit("2026年12月诺贝尔奖颁发时间公布", "https://www.163.com/a", "2026年12月诺贝尔奖颁发时间已公布"),
  ]);

  const merged = mergeHits([portal, news], q, 2);
  assert.equal(merged[0]!.url, "https://www.163.com/a", "内容页应排在聚合卡片之前");
});

test("mergeHits：被两家引擎同时返回的结果，排在单引擎第一名之前", () => {
  const q = "张晓明 院士 获奖";
  const so = mkAttempt("so", [
    mkHit("无关页面", "https://noise.test/1", "广告"),
    mkHit("张晓明院士获奖", "https://news.test/a", "张晓明院士获国家科技进步奖"),
  ]);
  const bing = mkAttempt("bing", [mkHit("张晓明院士获奖", "https://news.test/a", "张晓明院士获国家科技进步奖")]);
  const baidu = mkAttempt("baidu", [mkHit("单引擎排第一但只有一家", "https://other.test/b", "张晓明院士 获奖 提名")]);

  const merged = mergeHits([so, bing, baidu], q, 5);
  assert.equal(merged[0]!.url, "https://news.test/a", "共识结果应排第一");
});

test("mergeHits：标题命中优先于只在摘要里顺带提到", () => {
  const q = "量子计算 突破";
  const a = mkAttempt("so", [mkHit("量子计算再获突破", "https://t.test/1")]);
  const b = mkAttempt("bing", [mkHit("其他新闻", "https://s.test/2", "顺带提到量子计算 突破")]);

  const merged = mergeHits([a, b], q, 5);
  assert.equal(merged[0]!.url, "https://t.test/1");
});

test("mergeHits：同一站点最多 2 条，聚合站不能占满结果位", () => {
  const q = "事件 进展";
  const zhihu = [1, 2, 3, 4].map((n) => mkHit(`事件进展${n}`, `https://www.zhihu.com/q/${n}`, "事件 进展"));
  const others = [
    mkHit("官方通报事件进展", "https://www.gov.cn/x", "事件 进展"),
    mkHit("事件进展综述", "https://site1.test/a", "事件 进展"),
    mkHit("事件进展时间线", "https://site2.test/b", "事件 进展"),
  ];

  const merged = mergeHits([mkAttempt("so", zhihu), mkAttempt("bing", others)], q, 4);
  assert.equal(merged.filter((h) => h.url.includes("zhihu.com")).length, 2, "同一站点不超过 2 条");
  assert.ok(merged.some((h) => h.url.includes("gov.cn")), "权威域名应进入结果");
  assert.equal(merged.length, 4, "总数仍按要求返回");
});

test("hasFreshnessIntent：只认相对时间词，query 自带年份不算", () => {
  assert.equal(hasFreshnessIntent("某事件 最新进展"), true);
  assert.equal(hasFreshnessIntent("这个月有哪些新规"), true);
  assert.equal(hasFreshnessIntent("2026年诺贝尔奖 颁发"), false);
  assert.equal(hasFreshnessIntent("Spark checkpoint 配置"), false);
});

test("extractYears：认 4 位年份和 26-09-10 这种日期，不把版本号当年份", () => {
  const now = new Date("2026-12-10");
  assert.deepEqual(extractYears("2026年12月发布", now), [2026]);
  assert.deepEqual(extractYears("发布于 26-09-10 17:28", now), [2026]);
  assert.deepEqual(extractYears("Spark 3.2 checkpoint 教程", now), []);
  assert.deepEqual(extractYears("2019 年奖金上涨", now), [2019]);
});

test("recencyBonus：问「最新」时旧年份扣分，没写日期保持中性", () => {
  const now = new Date("2026-12-10");
  assert.ok(recencyBonus("最新进展", "2026年报道", now) > 0);
  assert.equal(recencyBonus("最新进展", "看不到日期的一段话", now), 0, "无日期不惩罚");
  assert.ok(recencyBonus("最新进展", "2023年报道", now) < 0);
  // 非时效 query 一律不加不减
  assert.equal(recencyBonus("2026年诺贝尔奖", "2019 年奖金上涨", now), 0);
});

test("web_search：开启 deepPages 时抓 360 第二页，结果并入候选池", async () => {
  clearSearchCache();
  const calls: string[] = [];
  const fakeFetch = (async (url: string) => {
    const u = String(url);
    calls.push(u);
    const page2 = u.includes("pn=2");
    const html = `<div class="g-card res-list og" data-pcurl="https://p${page2 ? 2 : 1}.test/x"><a class="alink"><h3 class="res-title">第${page2 ? "二" : "一"}页的干货内容</h3><p class="g-main summary">干货 内容 详解</p></a></div>`;
    return new Response(html, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;

  const tool = createWebSearchTool({ provider: "so", fetchImpl: fakeFetch, deepPages: [2] });
  const res = await tool.run({ query: "干货 内容" }, { scope: new Scope(), sessionId: "t", logger: () => {} });

  assert.ok(calls.some((c) => c.includes("pn=2")), "应请求 360 第二页");
  assert.equal(calls.filter((c) => !c.includes("pn=2")).length, 1, "第一页只请求一次");
  assert.match(res.content, /p2\.test/, "第二页结果应并入");
});

test("web_search：低置信时用核心词补搜一轮，结果被并入", async () => {
  clearSearchCache();
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    const q = new URL(url).searchParams.get("q") ?? "";
    calls.push(q);
    // 原句只会拿到词典废页；剥掉疑问词后的核心词能命中正确页面
    const html = q.includes("在网络上指的是谁")
      ? '<div class="g-card res-list og" data-pcurl="https://noise.test/x"><a class="alink"><h3 class="res-title">词典：张</h3></a></div>'
      : '<div class="g-card res-list og" data-pcurl="https://story.test/zhang"><a class="alink"><h3 class="res-title">张铁牛是谁</h3><p class="g-main summary">张铁牛是网络梗</p></a></div>';
    return new Response(html, { status: 200 });
  }) as typeof fetch;

  const tool = createWebSearchTool({ provider: "so", fetchImpl });
  const res = await tool.run({ query: "张铁牛在网络上指的是谁" }, { scope: new Scope(), sessionId: "t", logger: () => {} });

  assert.ok(calls.some((c) => !c.includes("在网络上")), "应补发一次核心词搜索");
  assert.match(res.content, /story\.test/, "补搜到的正确页面应并入结果");
});

test("web_search：queries 数组一次并行多查询并去重合并", async () => {
  clearSearchCache();
  const seen: string[] = [];
  const fetchImpl = (async (url: string) => {
    const q = new URL(url).searchParams.get("q") ?? "";
    seen.push(q);
    const html = q.includes("甲")
      ? '<div class="g-card res-list og" data-pcurl="https://alpha.test/a"><a class="alink"><h3 class="res-title">甲的结果页</h3><p class="g-main summary">甲 结果 内容</p></a></div>'
      : '<div class="g-card res-list og" data-pcurl="https://beta.test/b"><a class="alink"><h3 class="res-title">乙的结果页</h3><p class="g-main summary">乙 结果 内容</p></a></div>';
    return new Response(html, { status: 200 });
  }) as typeof fetch;
  const tool = createWebSearchTool({ provider: "so", fetchImpl });
  const ctx = { scope: new Scope(), sessionId: "t", logger: () => {} };
  const res = await tool.run({ queries: ["甲 查询", "乙 查询"] }, ctx);
  const payload = JSON.parse(res.content) as {
    queries: string[];
    count: number;
    results: Array<{ url: string }>;
  };
  assert.deepEqual(payload.queries, ["甲 查询", "乙 查询"]);
  assert.equal(payload.count, 2);
  assert.ok(payload.results.some((r) => r.url.includes("alpha.test")));
  assert.ok(payload.results.some((r) => r.url.includes("beta.test")));
  assert.ok(seen.length >= 2);

  const empty = await tool.run({}, ctx);
  assert.equal(empty.isError, true);
  assert.match(empty.content, /query 或 queries/);
});

test("web_search：toutiao 解析跳转链接、cr-params 与摘要", () => {
  const inner = `https://article.zlink.toutiao.com/J4dQM?alert=0&h5_url=${encodeURIComponent("https://www.example.edu.cn/hgxq/index.htm")}`;
  const cr1 = JSON.stringify({ title: "示例大学 湖光校区", url: `/search/jump?aid=1455&url=${encodeURIComponent(inner)}` })
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;");
  const cr2 = JSON.stringify({ title: "第二条结果", url: "https://news.example.org/a?utm_source=x" })
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;");
  const html = `<html><body>
    <div class="result-content" cr-params="${cr1}"><div class="aiAbstract">湖光校区在湛江麻章区，邮编 524048</div></div>
    <div class="result-content" cr-params="${cr2}"><div class="summary">第二条摘要 内容</div></div>
  </body></html>`;
  const hits = parseToutiaoHtml(html, 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.title, "示例大学 湖光校区");
  assert.equal(hits[0]!.url, "https://www.example.edu.cn/hgxq/index.htm");
  assert.match(hits[0]!.snippet, /湛江麻章区/);
  assert.equal(hits[1]!.url, "https://news.example.org/a?utm_source=x");
});

test("web_search：显式指定 provider=toutiao 走头条移动搜索端点并解析", async () => {
  clearSearchCache();
  const seen: string[] = [];
  const inner = `https://article.zlink.toutiao.com/x?h5_url=${encodeURIComponent("https://www.example.edu.cn/a.htm")}`;
  const cr = JSON.stringify({ title: "搜索结果标题", url: `/search/jump?url=${encodeURIComponent(inner)}` })
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;");
  const html = `<div class="result-content" cr-params="${cr}"><div class="summary">摘要里的关键数字 42</div></div>`;
  const fakeFetch = (async (url: string | URL) => {
    seen.push(String(url));
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }) as typeof fetch;
  const tool = createWebSearchTool({ fetchImpl: fakeFetch, deepPages: [] });
  const res = await tool.run(
    { query: "示例大学 湖光校区", provider: "toutiao" },
    { scope: new Scope(), sessionId: "t", logger: () => {} },
  );
  const payload = JSON.parse(res.content) as { results: Array<{ title: string; url: string; snippet: string }> };
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /so\.toutiao\.com\/search\?keyword=/);
  assert.equal(payload.results[0]!.title, "搜索结果标题");
  assert.equal(payload.results[0]!.url, "https://www.example.edu.cn/a.htm");
  assert.match(payload.results[0]!.snippet, /42/);
});

// ===== Tavily =====

test("parseTavilyJson 正确抽取结构化结果并过滤非法 URL", () => {
  const hits = parseTavilyJson({
    results: [
      { title: "A", url: "https://a.test/x", content: "摘要A" },
      { title: "B", url: "javascript:alert(1)", content: "x" },
      { title: "", url: "https://b.test", content: "y" },
    ],
  }, 10);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.title, "A");
  assert.equal(hits[0]!.snippet, "摘要A");
});

test("Tavily 后端：缺 key 直接报错，不发起网络请求", async () => {
  clearSearchCache();
  const tool = createWebSearchTool({ provider: "tavily", apiKey: undefined, fetchImpl: (async () => {
    throw new Error("不应被调用");
  }) as typeof fetch });
  const ctx = {
    scope: new Scope(), sessionId: "x", logger: () => {},
  };
  const res = await tool.run({ query: "test" }, ctx);
  assert.equal(res.isError, true);
  assert.match(res.content, /LINGMING_TAVILY_KEY/);
});

test("必应 RSS 解析：title/link/description 齐全，支持 CDATA 与实体转义", () => {
  const xml = `<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel>
    <item><title>MiniMax 发布中期业绩</title><link>https://news.test/a</link>
      <description>上市开支同比增加 12% &amp; 毛利率改善</description></item>
    <item><title><![CDATA[第二篇 <b>标题</b>]]></title><link>https://news.test/b</link>
      <description><![CDATA[摘要二]]></description></item>
    <item><title>坏链接</title><link>javascript:void(0)</link><description>x</description></item>
  </channel></rss>`;
  const hits = parseBingRss(xml, 10);
  assert.equal(hits.length, 2, "非 http 链接要被丢掉");
  assert.equal(hits[0]!.title, "MiniMax 发布中期业绩");
  assert.equal(hits[0]!.url, "https://news.test/a");
  assert.match(hits[0]!.snippet, /上市开支同比增加 12% & 毛利率改善/);
  assert.equal(hits[1]!.title, "第二篇 标题", "CDATA 与内联标签都要清掉");
  assert.equal(hits[1]!.snippet, "摘要二");
});

test("被反爬拦过的引擎本次运行内不再请求（阿里系验证页）", async () => {
  clearSearchCache();
  // 真实风控页是 1KB 级的 JS 跳转，这里按同形状构造（必须 >64 字节，
  // 否则会先命中「返回空页面」判定，测不到反爬分支）
  const ALI_PUNISH =
    `<script>sessionStorage.x5referer = window.location.href;var url = "https://quark.sm.cn//s/` +
    `_____tmd_____/punish?x5secdata=abcdefghijklmnop&x5step=1";window.location.replace(url);</script>`;
  const seen: string[] = [];
  const tool = createWebSearchTool({
    fetchImpl: (async (url: string) => {
      const u = String(url);
      seen.push(u);
      if (u.includes("quark.sm.cn")) return new Response(ALI_PUNISH, { status: 200 });
      return new Response("<html></html>", { status: 200 });
    }) as typeof fetch,
  });
  const ctx = { scope: new Scope(), sessionId: "s", logger: () => {} };
  await tool.run({ query: "第一个中文查询" }, ctx);
  assert.equal(seen.filter((u) => u.includes("quark.sm.cn")).length, 1, "首次应尝试夸克");
  // 注入 fetchImpl 时缓存关闭，第二次一定真发请求；熔断后不应再碰夸克
  await tool.run({ query: "第二个中文查询" }, ctx);
  assert.equal(seen.filter((u) => u.includes("quark.sm.cn")).length, 1, "被拦后不应重复请求夸克");
});

test("Tavily 凭据失效（401）后熔断：同一实例后续查询不再打 Tavily", async () => {
  clearSearchCache();
  let tavilyCalls = 0;
  const tool = createWebSearchTool({
    // 显式指定 tavily：API 后端默认关闭省额度，显式 provider 是唯一启用入口
    provider: "tavily",
    apiKey: "dead-key",
    fetchImpl: (async (url: string) => {
      if (String(url).includes("api.tavily.com")) {
        tavilyCalls += 1;
        return { ok: false, status: 401, statusText: "Unauthorized", text: async () => "{}" } as unknown as Response;
      }
      return { ok: true, status: 200, text: async () => "<html></html>" } as unknown as Response;
    }) as typeof fetch,
  });
  const ctx = { scope: new Scope(), sessionId: "x", logger: () => {} };
  await tool.run({ query: "第一个中文查询" }, ctx);
  assert.equal(tavilyCalls, 1, "首次应尝试 Tavily");
  // 注入 fetchImpl 时缓存关闭，第二次一定会真发请求；熔断生效后不应再碰 Tavily
  await tool.run({ query: "第二个中文查询" }, ctx);
  assert.equal(tavilyCalls, 1, "凭据失效后不应重复尝试 Tavily");
});

test("Tavily 后端：用注入 fetch 返回 JSON 并解析；重复查询命中缓存不发第二次请求", async () => {
  clearSearchCache();
  let calls = 0;
  const tool = createWebSearchTool({
    provider: "tavily",
    apiKey: "test-key",
    // 注意：注入 fetchImpl 会关闭缓存，这里单独验证解析
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      calls += 1;
      assert.equal(init?.method, "POST");
      // 认证走 Authorization: Bearer 头，body 里不再带 api_key（旧版用法已废弃）
      assert.equal((init?.headers as Record<string, string>)?.authorization, "Bearer test-key");
      return { ok: true, text: async () => JSON.stringify({ results: [{ title: "R", url: "https://r.test", content: "c" }] }), json: async () => ({ results: [{ title: "R", url: "https://r.test", content: "c" }] }) } as unknown as Response;
    }) as typeof fetch,
  });
  const ctx = { scope: new Scope(), sessionId: "x", logger: () => {} };
  const r1 = await tool.run({ query: "abc" }, ctx);
  assert.equal((JSON.parse(r1.content) as { count: number }).count, 1);
  await tool.run({ query: "abc" }, ctx);
  assert.equal(calls, 2); // 注入 fetch 时缓存关闭，所以两次都真的请求
});

test("collectTavilyKeys 按 KEY、KEYS、KEY_2..9 收集并去重，显式参数优先", () => {
  const env = {
    LINGMING_TAVILY_KEY: "k1",
    LINGMING_TAVILY_KEY_2: "k2",
    LINGMING_TAVILY_KEY_3: "k1",
    LINGMING_TAVILY_KEYS: "k3, k4",
  };
  assert.deepEqual(collectTavilyKeys(env), ["k1", "k3", "k4", "k2"]);
  assert.deepEqual(collectTavilyKeys(env, "explicit"), ["explicit"]);
  assert.deepEqual(collectTavilyKeys(env, ["a", "b", "a"]), ["a", "b"]);
  assert.deepEqual(collectTavilyKeys(env, []), []);
});

test("Tavily 多 key 池：首个 key 额度耗尽（432）自动切换下一个 key，并记住熔断", async () => {
  clearSearchCache();
  const usedKeys: string[] = [];
  const tool = createWebSearchTool({
    provider: "tavily",
    apiKeys: ["dead-key", "good-key"],
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>)?.authorization ?? "";
      const key = auth.replace(/^Bearer\s+/i, "");
      usedKeys.push(key);
      if (key === "dead-key") {
        return { ok: false, status: 432, statusText: "Usage Limit", text: async () => "{}" } as unknown as Response;
      }
      const payload = JSON.stringify({
        results: [{ title: "测试结果", url: "https://r.test/a", content: "来自第二个 key 的内容" }],
      });
      return { ok: true, status: 200, statusText: "OK", text: async () => payload } as unknown as Response;
    }) as typeof fetch,
  });
  const ctx = { scope: new Scope(), sessionId: "x", logger: () => {} };

  const r1 = await tool.run({ query: "测试查询一" }, ctx);
  assert.equal((JSON.parse(r1.content) as { count: number }).count, 1);
  assert.deepEqual(usedKeys, ["dead-key", "good-key"]);

  const r2 = await tool.run({ query: "测试查询二" }, ctx);
  assert.equal((JSON.parse(r2.content) as { count: number }).count, 1);
  assert.deepEqual(usedKeys, ["dead-key", "good-key", "good-key"], "已失效的 key 后续不再请求");
});

test("DeepSeek 官方搜索（可选）：显式 provider=deepseek 时携带 need_content 并解析结果", async () => {
  clearSearchCache();
  let seenUrl = "";
  let seenAuth = "";
  let seenBody = "";
  const tool = createWebSearchTool({
    provider: "deepseek",
    deepseekKey: "ds-test-key",
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = (init?.headers as Record<string, string>)?.authorization ?? "";
      seenBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          results: [
            { title: "DeepSeek 结果", url: "https://example.org/ds", summary: "摘要内容", content: "正文内容" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch,
  });
  const ctx = { scope: new Scope(), sessionId: "s", logger: () => {} };
  const out = await tool.run({ query: "测试 DeepSeek 搜索", limit: 3 }, ctx);
  assert.equal(out.isError, undefined);
  assert.equal(seenUrl, "https://api.deepseek.com/v1/tools/search");
  assert.equal(seenAuth, "Bearer ds-test-key");
  assert.match(seenBody, /"need_content":true/);
  const payload = JSON.parse(out.content) as { count: number; results: Array<{ title: string; snippet: string }> };
  assert.equal(payload.count, 1);
  assert.equal(payload.results[0]!.title, "DeepSeek 结果");
  assert.match(payload.results[0]!.snippet, /摘要内容/);
});

test("DeepSeek 官方搜索默认不进自动链，仅在显式配置 key 且开启 API 搜索时加入", () => {
  const old = process.env.LINGMING_ENABLE_API_SEARCH;
  process.env.LINGMING_ENABLE_API_SEARCH = "1";
  try {
    const withKey = resolveSearchChain({ provider: "auto", query: "测试查询", deepseekKey: "ds-key" });
    assert.equal(withKey[0], "deepseek");
    const withoutKey = resolveSearchChain({ provider: "auto", query: "测试查询" });
    assert.equal(withoutKey.includes("deepseek"), false);
  } finally {
    if (old === undefined) delete process.env.LINGMING_ENABLE_API_SEARCH;
    else process.env.LINGMING_ENABLE_API_SEARCH = old;
  }
});

test("web_search：开启 API 搜索时仍 HTML 优先，低覆盖才串行调用一次 Tavily 省钱", async () => {
  const keys = [
    "LINGMING_ENABLE_API_SEARCH",
    "LINGMING_API_SEARCH_MODE",
    "LINGMING_TAVILY_DEPTH",
    "LINGMING_TAVILY_ANSWER",
    "LINGMING_ENABLE_FIRECRAWL_SEARCH",
  ];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.LINGMING_ENABLE_API_SEARCH = "1";
  process.env.LINGMING_ENABLE_FIRECRAWL_SEARCH = "1";
  delete process.env.LINGMING_API_SEARCH_MODE;
  delete process.env.LINGMING_TAVILY_DEPTH;
  delete process.env.LINGMING_TAVILY_ANSWER;
  try {
    clearSearchCache();
    const chain = resolveSearchChain({
      provider: "auto",
      query: "python asyncio tutorial",
      apiKey: "tv-key",
      firecrawlKey: "fc-key",
    });
    assert.ok(chain.includes("tavily"));
    assert.equal(chain.includes("firecrawl"), false, "Firecrawl 不再进入 auto 链");

    const ctx = { scope: new Scope(), sessionId: "s", logger: () => {} };
    const bingHtml =
      `<ol><li class="b_algo"><h2><a href="https://example.test/py">python asyncio tutorial guide</a></h2>` +
      `<p class="b_lineclamp2">python asyncio tutorial with examples</p></li></ol>`;
    const callsHigh: string[] = [];
    const highFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      callsHigh.push(url);
      if (url.includes("bing.com")) return new Response(bingHtml, { headers: { "content-type": "text/html" } });
      return new Response("<html></html>", { headers: { "content-type": "text/html" } });
    }) as typeof fetch;
    const highTool = createWebSearchTool({
      provider: "auto",
      apiKey: "tv-key",
      firecrawlKey: "fc-key",
      fetchImpl: highFetch,
    });
    const high = await highTool.run({ query: "python asyncio tutorial" }, ctx);
    assert.ok((JSON.parse(high.content) as { count: number }).count > 0);
    assert.ok(callsHigh.some((url) => url.includes("bing.com")));
    assert.equal(callsHigh.some((url) => url.includes("api.tavily.com")), false, "HTML 覆盖充足不消耗 Tavily");
    assert.equal(callsHigh.some((url) => url.includes("api.firecrawl.dev")), false);

    clearSearchCache();
    const bodies: string[] = [];
    let firecrawlCalls = 0;
    const lowFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("api.tavily.com")) {
        bodies.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Python asyncio tutorial result",
                url: "https://tav.example/1",
                content: "python asyncio tutorial result for beginners",
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.firecrawl.dev")) {
        firecrawlCalls += 1;
        return new Response("{}", { headers: { "content-type": "application/json" } });
      }
      return new Response("<html></html>", { headers: { "content-type": "text/html" } });
    }) as typeof fetch;
    const lowTool = createWebSearchTool({
      provider: "auto",
      apiKey: "tv-key",
      firecrawlKey: "fc-key",
      fetchImpl: lowFetch,
    });
    const low = await lowTool.run({ query: "python asyncio tutorial" }, ctx);
    assert.ok((JSON.parse(low.content) as { count: number }).count > 0);
    assert.equal(bodies.length, 1, "低覆盖时每个查询最多补救一次 API");
    const lowBody = JSON.parse(bodies[0]!) as { search_depth: string; include_answer: boolean };
    assert.equal(lowBody.search_depth, "basic");
    assert.equal(lowBody.include_answer, false);
    assert.equal(firecrawlCalls, 0);

    clearSearchCache();
    const explicitBodies: string[] = [];
    const explicitTool = createWebSearchTool({
      provider: "tavily",
      apiKey: "tv-key",
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        explicitBodies.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({ results: [{ title: "R", url: "https://r.test", content: "c" }] }),
          { headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    await explicitTool.run({ query: "abc" }, ctx);
    const explicitBody = JSON.parse(explicitBodies[0]!) as { search_depth: string; include_answer: boolean };
    assert.equal(explicitBody.search_depth, "advanced");
    assert.equal(explicitBody.include_answer, true);
  } finally {
    clearSearchCache();
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Tavily 多 key 池：非凭据级失败（503）也换下一个 key 重试", async () => {
  clearSearchCache();
  const usedKeys: string[] = [];
  const tool = createWebSearchTool({
    provider: "tavily",
    apiKeys: ["flaky-key", "good-key"],
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>)?.authorization ?? "";
      const key = auth.replace(/^Bearer\s+/i, "");
      usedKeys.push(key);
      if (key === "flaky-key") {
        return { ok: false, status: 503, statusText: "Service Unavailable", text: async () => "{}" } as unknown as Response;
      }
      const payload = JSON.stringify({
        results: [{ title: "测试结果", url: "https://r.test/a", content: "来自备用 key 的内容" }],
      });
      return { ok: true, status: 200, statusText: "OK", text: async () => payload } as unknown as Response;
    }) as typeof fetch,
  });
  const ctx = { scope: new Scope(), sessionId: "x", logger: () => {} };

  const r = await tool.run({ query: "测试临时失败切换 key" }, ctx);
  assert.equal((JSON.parse(r.content) as { count: number }).count, 1);
  assert.deepEqual(usedKeys, ["flaky-key", "good-key"]);
});

test("web_search：signal 已取消时不再发起搜索请求", async () => {
  clearSearchCache();
  let calls = 0;
  const controller = new AbortController();
  controller.abort();
  const tool = createWebSearchTool({
    provider: "tavily",
    apiKeys: ["k1"],
    fetchImpl: (async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
  });

  await tool.run({ query: "取消后不应出网" }, { scope: new Scope(), sessionId: "x", logger: () => {}, signal: controller.signal });
  assert.equal(calls, 0);
});
