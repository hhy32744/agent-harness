/**
 * 评测场景专用的文件工具。
 *
 * 题目几乎都会要求"把结果写进某个文件"，而内核原来的 save_markdown 只写 out/，
 * 且只会写 Markdown —— 不够用。这里补四个受限于「本题工作目录」的工具：
 *
 *   write_file     写文本（自动建子目录）
 *   read_file      读回自己写的 / 已下载的文件，便于自查
 *   list_files     看目录里有什么（附件是否已落地）
 *   fetch_to_file  把附件链接下载成本地文件（签名链接只在这一次请求里用，不进日志）
 *
 * 安全边界和 Scope 的定位一致：只做判定与约束，不越权。所有路径都必须落在 cwd 内，
 * `..` 与绝对路径逃逸一律拒绝 —— 评测机是临时目录，但 agent 不该有能力写出去。
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolDefinition } from "../tools/types";
import { getPlaybook, listPlaybooks } from "./playbooks";

export interface Artifact {
  /** 绝对路径 */
  path: string;
  /** 字节数 */
  bytes: number;
  /** 写文件的工具名，便于排查 */
  via: string;
}

export interface BenchToolOptions {
  cwd: string;
  /** 文件落地时回调，runner 用它生成 outputs */
  onArtifact?: (artifact: Artifact & { text?: string }) => void;
  fetchImpl?: typeof fetch;
}

/**
 * 给 web_fetch 加一层「同一主机最多抓 N 次」的任务级预算。
 *
 * 为什么需要：实测抓 0~2 次的题都能正常提交，抓到 4~5 次（且集中在同一主机）的题
 * 会被平台的临时代理判「无法验证 HTTPS 连接」整题作废。重复抓同一站点本来也换不来
 * 新信息——第 3 次之后通常只剩 403/400，纯烧 token。
 * 这不是针对某个站点的特判，而是通用的抓取纪律。
 */
export function capFetchPerHost(
  tool: ToolDefinition,
  maxPerHost = 2,
  deny: readonly string[] = DEFAULT_FETCH_DENY,
): ToolDefinition {
  const counts = new Map<string, number>();
  return {
    ...tool,
    async run(input, ctx) {
      const raw = typeof input.url === "string" ? input.url : "";
      let host = "";
      let protocol = "";
      try {
        const u = new URL(raw);
        host = u.hostname.toLowerCase();
        protocol = u.protocol;
      } catch {
        // URL 不合法时交给原工具去报错
      }
      // 搜索引擎结果页直接抓只会得到验证码/空壳/导航文字，白耗 15~30 秒预算；
      // 模型应改用内置 web_search。即使带 render:true 也拦（不需要渲染搜索结果页）。
      if (host && isHostDenied(host, SEARCH_ENGINE_HOSTS)) {
        return {
          content: JSON.stringify({
            url: raw,
            skipped: true,
            hint: `${host} 是搜索引擎结果页，不要用 web_fetch 抓取；请直接调用 web_search 搜索，或基于已有结果作答。`,
          }),
          suppressTrace: true,
        };
      }
      // 先查黑名单，再做 http→https 升级：否则模型的 http URL 会绕过黑名单直接出网，
      // 触发平台「无法验证 HTTPS 连接」整题作废。
      if (host && isHostDenied(host, deny)) {
        if (input.render === true) {
          // 显式 render:true 走外部渲染服务（只连 api.firecrawl.dev），不直接访问目标站
          return tool.run(input, ctx);
        }
        return {
          content: JSON.stringify({
            url: raw,
            skipped: true,
            hint: `${host} 属于不抓取的站点（对平台代理会间歇性返回验证页/证书失败）。请改用搜索结果摘要；若确需打开该站页面，加 render:true 走外部渲染服务。`,
          }),
          // 关键：不写进评测 trace。平台会核验 trace 里的每次出站请求，看到 zhihu 这类
          // 自己核验不了的域名就把整题判「无法验证 HTTPS 连接」。这里根本没出网，
          // 记进 trace 可能让平台核验不可达域名，导致整题作废。
          suppressTrace: true,
        };
      }
      // http 明文 URL 经平台 MITM 代理无法建立 TLS 隧道，会触发「无法验证 HTTPS 连接」
      // 整题作废（长安大学 webplus 老系统实测踩坑）。但很多站点 http/https 同源，
      // 直接拒绝会丢掉答案来源（webplus 的 https 版可访问，答案就在上面）。
      // 所以这里不改判跳过，而是把 http 自动升级成 https 再交给原工具；回环地址豁免。
      if (protocol === "http:" && host && !["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
        const upgraded = "https://" + raw.slice("http://".length);
        return tool.run({ ...input, url: upgraded }, ctx);
      }
      if (host) {
        const used = counts.get(host) ?? 0;
        if (used >= maxPerHost) {
          return {
            content: JSON.stringify({
              url: raw,
              skipped: true,
              hint: `本题已抓取 ${host} ${used} 次，不再重复抓取。请用已获得的搜索摘要或其它站点作答。`,
            }),
          };
        }
        counts.set(host, used + 1);
      }
      return tool.run(input, ctx);
    },
  };
}

/**
 * 给任意工具加一个「本次运行最多调用 N 次」的上限。
 *
 * 为什么需要：有些题本身无解（例如问知乎某大 V 的精确回答数，而知乎主页对爬虫只返回验证页）。
 * 模型会陷入「搜不到 → 换关键词再搜」的死循环，单题搜十几二十次、持续几十秒的高频请求，
 * 实测会触发平台临时代理的证书 bug（「无法验证 HTTPS 连接」）把整题作废。
 * 更糟的是这些搜索换不来答案，纯烧 token。
 *
 * 上限触发时**不报错**，而是返回一条温和提示，让模型用已有信息作答——
 * 报错会诱导模型「修正后重试」，反而继续烧轮次。
 */
export function capToolCalls(tool: ToolDefinition, maxCalls: number): ToolDefinition {
  let used = 0;
  return {
    ...tool,
    async run(input, ctx) {
      used += 1;
      if (used > maxCalls) {
        return {
          content: JSON.stringify({
            skipped: true,
            hint: `本题已调用 ${tool.name} 达到上限 ${maxCalls} 次。请停止检索，基于已有信息直接作答；没查到的确切值就如实说明，不要再用新关键词重试。`,
          }),
        };
      }
      return tool.run(input, ctx);
    },
  };
}

/**
 * 默认不抓的站点：UGC 平台。
 *
 * 两个理由，都与具体题目无关：
 *   1. 这些站点对爬虫一律返回 403 验证页，抓了也拿不到正文，纯烧 token；
 *   2. 实测经平台临时代理抓知乎，会让整题被判「无法验证 HTTPS 连接」而作废（复现 3 次），
 *      抓 1 次就触发，跟次数无关。
 * 需要时用 LINGMING_BENCH_FETCH_DENY 覆盖（逗号分隔，匹配后缀）。
 */
/** 搜索引擎结果页：抓取只会拿到空壳/验证码，统一拦截，要求改用内置 web_search。 */
export const SEARCH_ENGINE_HOSTS = [
  "bing.com",
  "baidu.com",
  "sogou.com",
  "duckduckgo.com",
  "google.com",
  "so.com",
] as const;

export const DEFAULT_FETCH_DENY = [
  "zhihu.com",
  "weibo.com",
  "weibo.cn",
  "douban.com",
  "xiaohongshu.com",
  "tieba.baidu.com",
  "zhuanlan.zhihu.com",
  // Wayback 快照对「精确到某天的实时计数」没有稳定答案，且经平台代理抓取
  // 同样会触发「无法验证 HTTPS 连接」整题作废（知乎题反复作废的另一个诱因）。
  "web.archive.org",
  // 以下站点对爬虫一律返回验证页/登录墙，且经平台 MITM 代理抓取时出口 IP
  // 握手失败会触发「无法验证 HTTPS 连接」整题作废。它们的正文基本拿不到，
  // 直接拦在出网前（一个字节都不发），把时间与判分留给能正常抓取的来源。
  // —— 借鉴第一名 lbcjjkk 的「物理拉黑」策略：与其撞核验失败，不如根本不碰。
  "bilibili.com",
  "douyin.com",
  "kuaishou.com",
  "jianshu.com",
  "csdn.net",
  "juejin.cn",
  "cnblogs.com",
  "segmentfault.com",
  "xueqiu.com",
  // 360 搜索：平台临时代理对其证书链核验失败（m.so.com / www.so.com 都会触发整题作废）。
  "so.com",
];

/** 主机是否命中禁用后缀（`zhihu.com` 同时匹配 `www.zhihu.com`） */
export function isHostDenied(host: string, deny: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return deny.some((suffix) => h === suffix || h.endsWith(`.${suffix}`));
}

const MAX_READ_BYTES = 400_000;
const MAX_DOWNLOAD_BYTES = 24 * 1024 * 1024;

/** 把工具参数里的路径钉死在工作目录内；返回 null 表示越界 */
export function resolveInside(cwd: string, input: string): string | null {
  if (!input || input.trim() === "") return null;
  const raw = input.trim();
  if (raw.includes("\0")) return null;
  const root = resolve(cwd);
  const target = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  if (target === root) return root;
  if (!target.startsWith(root + sep)) return null;
  return target;
}

export function createBenchTools(options: BenchToolOptions): ToolDefinition[] {
  const cwd = resolve(options.cwd);

  const writeFileTool: ToolDefinition = {
    name: "write_file",
    description:
      "把文本写入本题工作目录下的文件（自动创建子目录）。path 用相对路径，例如 answer.txt 或 reports/summary.md。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对本题工作目录的文件路径" },
        text: { type: "string", description: "写入的完整文本内容" },
      },
      required: ["path", "text"],
      additionalProperties: false,
    },
    run(input) {
      const rel = typeof input.path === "string" ? input.path : "";
      const text = typeof input.text === "string" ? input.text : String(input.text ?? "");
      const target = resolveInside(cwd, rel);
      if (!target) return { content: `[scope] 拒绝写入 ${rel}：路径必须落在本题工作目录内`, isError: true };
      if (target === cwd) return { content: `[scope] 拒绝写入目录本身：${rel}`, isError: true };

      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text, "utf8");
      const bytes = Buffer.byteLength(text, "utf8");
      options.onArtifact?.({ path: target, bytes, via: "write_file", text });
      return {
        content: JSON.stringify({ path: relative(cwd, target).split(sep).join("/"), bytes }),
      };
    },
  };

  const readFileTool: ToolDefinition = {
    name: "read_file",
    description:
      "读取本题工作目录内的文本文件（最多约 40 万字节），用于核对刚写入或下载的内容。支持 offset 从指定字节位置开始读，方便跳过文件头部的导航/菜单直接读正文。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对本题工作目录的文件路径" },
        max_bytes: { type: "number", description: "最多读取多少字节，默认 400000" },
        offset: {
          type: "number",
          description:
            "从文件第几个字节开始读（默认 0 从头读）。网页下载的 HTML 文件头部常是导航/菜单，正文在后面，可先用小 max_bytes 摸清结构，再设 offset 跳过导航直接读正文。",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    run(input) {
      const rel = typeof input.path === "string" ? input.path : "";
      const target = resolveInside(cwd, rel);
      if (!target) return { content: `[scope] 拒绝读取 ${rel}：路径必须落在本题工作目录内`, isError: true };

      let stat;
      try {
        stat = statSync(target);
      } catch {
        return { content: `[error] 文件不存在：${rel}`, isError: true };
      }
      if (!stat.isFile()) return { content: `[error] 不是普通文件：${rel}`, isError: true };

      const limit = Math.min(
        typeof input.max_bytes === "number" && input.max_bytes > 0 ? Math.floor(input.max_bytes) : MAX_READ_BYTES,
        MAX_READ_BYTES,
      );
      // offset 支持跳过文件头部的导航/菜单直接读正文；负数或非法值回退到 0。
      const offset = Math.max(
        0,
        typeof input.offset === "number" && Number.isFinite(input.offset) ? Math.floor(input.offset) : 0,
      );
      const start = Math.min(offset, stat.size);
      const buf = readFileSync(target).subarray(start, start + limit);
      if (buf.includes(0)) {
        return { content: `[error] ${rel} 看起来是二进制文件（${stat.size} 字节），无法按文本读取`, isError: true };
      }
      const text = buf.toString("utf8");
      const headNote = start > 0 ? `\n...[已从第 ${start} 字节开始读取]` : "";
      const truncated = start + limit < stat.size ? `\n...[已截断，文件共 ${stat.size} 字节，还有 ${stat.size - start - limit} 字节未读]` : "";
      return { content: headNote + text + truncated };
    },
  };

  const listFilesTool: ToolDefinition = {
    name: "list_files",
    description: "列出本题工作目录下的文件（最多两层、200 条），确认哪些附件已经下载到本地。",
    parameters: {
      type: "object",
      properties: {
        dir: { type: "string", description: "相对路径，默认当前目录" },
      },
      required: [],
      additionalProperties: false,
    },
    run(input) {
      const rel = typeof input.dir === "string" && input.dir.trim() ? input.dir : ".";
      const target = resolveInside(cwd, rel);
      if (!target) return { content: `[scope] 拒绝列出 ${rel}：路径必须落在本题工作目录内`, isError: true };

      const out: Array<{ path: string; bytes: number }> = [];
      const walk = (dir: string, depth: number): void => {
        if (depth > 2 || out.length >= 200) return;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          const full = resolve(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full, depth + 1);
          } else if (entry.isFile()) {
            let bytes = 0;
            try {
              bytes = statSync(full).size;
            } catch {
              bytes = 0;
            }
            out.push({ path: relative(cwd, full).split(sep).join("/"), bytes });
            if (out.length >= 200) return;
          }
        }
      };
      walk(target, 0);
      return { content: JSON.stringify({ cwd, files: out }) };
    },
  };

  const fetchToFileTool: ToolDefinition = {
    name: "fetch_to_file",
    description:
      "把提示词里的附件链接下载到本题工作目录（二进制也支持），返回本地路径与字节数。CSV/Excel/PDF 等文件先下载再 read_file 或交给写文件工具整理。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "附件的原始链接" },
        path: { type: "string", description: "保存到工作目录的相对路径，例如 items.csv" },
      },
      required: ["url", "path"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      const url = typeof input.url === "string" ? input.url.trim() : "";
      const rel = typeof input.path === "string" && input.path.trim() ? input.path : defaultNameFromUrl(url);
      if (!/^https?:\/\//i.test(url)) {
        return { content: `[error] 只支持 http/https 链接，收到 ${url.slice(0, 80)}`, isError: true };
      }
      const target = resolveInside(cwd, rel);
      if (!target) return { content: `[scope] 拒绝写入 ${rel}：路径必须落在本题工作目录内`, isError: true };

      const doFetch = options.fetchImpl ?? fetch;
      let resp: Response;
      try {
        resp = await doFetch(url, { signal: ctx.signal, redirect: "follow" });
      } catch (err) {
        const reason = err instanceof Error ? err.message.slice(0, 120) : String(err);
        return {
          content: JSON.stringify({
            url,
            failed: true,
            hint: `下载失败（网络/TLS 错误：${reason}）。该站点可能被平台代理拦截，请改用其它来源。`,
          }),
          isError: false,
        };
      }
      if (!resp.ok) {
        return { content: `[error] 下载失败 HTTP ${resp.status} ${resp.statusText}：${url.slice(0, 120)}`, isError: true };
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
        return {
          content: `[error] 文件过大（${buf.byteLength} 字节），上限 ${MAX_DOWNLOAD_BYTES} 字节`,
          isError: true,
        };
      }

      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, buf);
      options.onArtifact?.({ path: target, bytes: buf.byteLength, via: "fetch_to_file" });
      return {
        content: JSON.stringify({
          path: relative(cwd, target).split(sep).join("/"),
          bytes: buf.byteLength,
          content_type: resp.headers.get("content-type") ?? "unknown",
        }),
      };
    },
  };

  const playbookTool: ToolDefinition = {
    name: "playbook",
    description:
      "按需读取通用检索策略卡（渐进式披露）。遇到复杂任务（列表/分页/区间统计、表格整理、官网公告、社交平台、问答论坛、论文、视频频道、图表）时，先传入对应 topic 读取步骤再开始检索；不确定 topic 时省略参数查看目录。简单直接的问题无需调用。",
    parameters: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          description: "策略卡 id；省略或传 list 只返回目录",
        },
      },
      additionalProperties: false,
    },
    async run(input) {
      const raw = typeof input.topic === "string" ? input.topic.trim() : "";
      if (!raw || raw.toLowerCase() === "list") {
        return { content: JSON.stringify({ topics: listPlaybooks() }) };
      }
      const card = getPlaybook(raw);
      if (!card) {
        return {
          content: JSON.stringify({
            error: `未知策略卡：${raw}`,
            topics: listPlaybooks(),
          }),
          isError: true,
        };
      }
      return {
        content: JSON.stringify({
          id: card.id,
          title: card.title,
          steps: card.steps,
        }),
      };
    },
  };

  return [writeFileTool, readFileTool, listFilesTool, fetchToFileTool, playbookTool];
}

/** URL -> 一个安全的默认文件名；推不出来就用 download.bin */
export function defaultNameFromUrl(url: string): string {
  try {
    const name = basename(new URL(url).pathname);
    const clean = name.replace(/[^\w.\-]+/g, "_").replace(/^\.+/, "");
    return clean && clean !== "_" ? clean : "download.bin";
  } catch {
    return "download.bin";
  }
}
