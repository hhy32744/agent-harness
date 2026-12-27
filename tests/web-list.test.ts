import { test } from "node:test";
import assert from "node:assert/strict";
import { Scope, createWebListTool } from "../src";

function scope(): Scope {
  return new Scope({ maxTurns: 4, maxToolCalls: 4, maxOutputChars: 2000, toolTimeoutMs: 5000 });
}

function page(rows: Array<{ title: string; date: string }>, nextHref?: string): string {
  const items = rows
    .map(
      (r) =>
        `<li><a href="/article/${encodeURIComponent(r.title)}" title="${r.title}">${r.title}</a><span class="date">${r.date}</span></li>`,
    )
    .join("\n");
  const next = nextHref ? `<a href="${nextHref}">下一页&gt;&gt;</a>` : "";
  return `<!doctype html><html><body><ul>${items}</ul><div class="pager">${next}</div></body></html>`;
}

test("web_list 自动翻页并按日期区间统计条目", async () => {
  const pages: Record<string, string> = {
    "https://example.edu.cn/notice/list.htm": page(
      [
        { title: "关于2024年秋季学期选课安排的通知", date: "2024-08-10" },
        { title: "关于公布暑期实践优秀团队名单的公告", date: "2024-08-08" },
      ],
      "list2.htm",
    ),
    "https://example.edu.cn/notice/list2.htm": page(
      [
        { title: "关于举办教师教学能力提升培训的通知", date: "2024-08-05" },
        { title: "关于2024年度科研项目申报的通知", date: "2024-08-02" },
      ],
      "list3.htm",
    ),
    "https://example.edu.cn/notice/list3.htm": page([
      { title: "关于暑期校园网络维护安排的通知", date: "2024-07-30" },
      { title: "关于毕业生档案转递事项的公告", date: "2024-07-28" },
    ]),
  };
  const fakeFetch = (async (url: string) => {
    const html = pages[url];
    if (!html) return new Response("not found", { status: 404 });
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }) as unknown as typeof fetch;

  const tool = createWebListTool();
  const res = await tool.run(
    { url: "https://example.edu.cn/notice/list.htm", dateFrom: "2024-08-03", dateTo: "2024-08-31" },
    { scope: scope(), fetch: fakeFetch, logger: () => {} } as never,
  );
  assert.equal(res.isError, false);
  const data = JSON.parse(res.content);
  assert.equal(data.count, 3);
  assert.equal(data.pages, 2);
  assert.equal(data.stopReason, "已翻到起始日期之前");
  assert.equal(data.items[0].date, "2024-08-10");
  assert.equal(data.items[1].date, "2024-08-08");
  assert.equal(data.items[2].date, "2024-08-05");
  assert.equal(data.earliest, "2024-08-02");
});

test("web_list 支持没有 title 属性的普通锚文本与 dateFrom/dateTo 校验", async () => {
  const html = `<!doctype html><html><body>
    <ul>
      <li><a href="/a">关于做好新生报到工作的通知</a> 2024年9月1日</li>
      <li><a href="/b">关于开学第一周教学检查的安排</a> 2024-09-03</li>
      <li><a href="/c">关于开展实验室安全检查的公告</a> 2024/09/05</li>
    </ul>
    <a rel="next" href="/list2.htm">Next</a>
  </body></html>`;
  const page2 = `<ul><li><a href="/d">关于中秋节放假安排的通知</a> 2024-09-10</li></ul>`;
  const fakeFetch = (async (url: string) => {
    const body = url.endsWith("/list2.htm") ? page2 : html;
    return new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }) as unknown as typeof fetch;
  const tool = createWebListTool();

  const res = await tool.run(
    { url: "https://example.edu.cn/news/index.htm", dateFrom: "2024-09-01", dateTo: "2024-09-30" },
    { scope: scope(), fetch: fakeFetch, logger: () => {} } as never,
  );
  assert.equal(res.isError, false);
  const data = JSON.parse(res.content);
  assert.equal(data.count, 4);
  assert.equal(data.earliest, "2024-09-01");
  assert.equal(data.latest, "2024-09-10");

  const bad = await tool.run(
    { url: "https://example.edu.cn/news/index.htm", dateFrom: "2024/9" },
    { scope: scope(), fetch: fakeFetch, logger: () => {} } as never,
  );
  assert.equal(bad.isError, true);
  assert.match(bad.content, /YYYY-MM-DD/);
});