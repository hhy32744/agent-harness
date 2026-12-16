/**
 * 出站代理支持（评测平台要求）。
 *
 * 背景：新版平台（3072 起）会向 Agent 注入**带认证的**代理环境变量和一张临时 CA，
 * 并要求所有出站请求都经过它的 MITM 代理；检测到绕开代理的连接就把整题判
 * 「无法验证 HTTPS 连接」作废。
 *
 * 平台实测注入（Node v22.22.2）：
 *   https_proxy=http://runner:<token>@127.0.0.1:<port>   （**小写**）
 *   http_proxy=http://runner:<token>@127.0.0.1:<port>
 *   NODE_EXTRA_CA_CERTS=<ca-bundle.pem>
 *   NODE_USE_ENV_PROXY=1
 *
 * 结论（用假代理 + 干净子进程逐项实测，别信印象）：
 *   - Node 的 `NODE_USE_ENV_PROXY=1` **会认小写 `https_proxy`**，自动用 EnvHttpProxyAgent
 *     接管全局 fetch，且自动附带 `Proxy-Authorization`（Basic user:pass）。这条路径
 *     走代理是可靠的（首包就是 CONNECT + Basic 认证）。
 *   - 我们自己再包一层 ProxyAgent / EnvHttpProxyAgent，会和 Node 的自动接管叠成
 *     「双重代理」，表现为预检时好时坏（TLS 偶发失败）——这就是之前反复翻车的根因。
 *
 * 所以正确策略是：**尊重 Node 的自动接管**。
 *   - `NODE_USE_ENV_PROXY` 为真（或带 --use-env-proxy）→ 交还全局 fetch，让 Node 自己走代理；
 *   - 否则但存在代理变量 → 自己构造 ProxyAgent 显式走代理（兜底 Node 旧版/非标准注入）；
 *   - 都没有 → 全局 fetch 直连。
 *
 * 仍然刻意做成「可选能力」：没装 undici / 构造失败 → 静默退回全局 fetch（SEA 打包时尤其重要）。
 */
import type { Dispatcher } from "undici";

/** 从环境变量里挑出代理 URL（大小写都认，https 优先，其次 http，最后 all） */
export function resolveProxyUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw =
    env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
  const url = (raw ?? "").trim();
  return url || undefined;
}

/** 是否配置了任一代理变量（大小写两种写法都要认，Windows 上很常见） */
export function hasProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveProxyUrl(env) !== undefined;
}

/**
 * Node 运行时是否已经自己接管了环境代理。
 *
 * 判据二选一（任一成立即可，和 Node 自身语义一致）：
 *   - 启动参数带 `--use-env-proxy`；
 *   - 环境变量 `NODE_USE_ENV_PROXY` 为真值（1/true/yes/on，空串与 0/false 视为关闭）。
 * 为真时全局 fetch 已被 Node 换成 EnvHttpProxyAgent，我们绝不能再包一层。
 */
export function isNodeEnvProxyOn(
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
): boolean {
  if (execArgv.includes("--use-env-proxy")) return true;
  const raw = (env.NODE_USE_ENV_PROXY ?? "").trim().toLowerCase();
  if (!raw) return false;
  return !["0", "false", "no", "off"].includes(raw);
}

let cached: typeof fetch | undefined;

/** 按代理 URL 构造 undici dispatcher；socks 走 Socks5ProxyAgent，其余走 ProxyAgent */
function buildDispatcher(proxyUrl: string): Dispatcher | undefined {
  try {
    // 延迟 require：undici 缺失时不该影响启动（例如只跑单测或精简部署）
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const undici = require("undici") as {
      ProxyAgent?: new (uri: string) => Dispatcher;
      Socks5ProxyAgent?: new (uri: string) => Dispatcher;
    };
    if (/^socks/i.test(proxyUrl)) {
      return undici.Socks5ProxyAgent ? new undici.Socks5ProxyAgent(proxyUrl) : undefined;
    }
    return undici.ProxyAgent ? new undici.ProxyAgent(proxyUrl) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 返回一个「会正确走代理」的 fetch。
 *
 * 只在首次调用时决策：进程启动后代理变量不会再变，重复决策只是浪费。
 */
export function proxyFetch(env: NodeJS.ProcessEnv = process.env): typeof fetch {
  if (cached) return cached;
  // 1) Node 已自动接管代理 → 交还全局 fetch，避免双重代理。
  if (isNodeEnvProxyOn(env)) {
    cached = fetch;
    if (env.LINGMING_DEBUG_ENV === "1") {
      const line = "[proxy] NODE_USE_ENV_PROXY 已接管，用全局 fetch\n";
      process.stderr.write(line);
      appendDiagnostic(env, line);
    }
    return cached;
  }
  // 2) 没有代理变量 → 直连。
  const proxyUrl = resolveProxyUrl(env);
  if (!proxyUrl) {
    cached = fetch;
    if (env.LINGMING_DEBUG_ENV === "1") process.stderr.write("[proxy] 无代理变量，用全局 fetch（直连）\n");
    return cached;
  }
  // 3) 有代理变量但 Node 没接管 → 自己构造 ProxyAgent 兜底。
  const dispatcher = buildDispatcher(proxyUrl);
  if (!dispatcher) {
    cached = fetch;
    if (env.LINGMING_DEBUG_ENV === "1") process.stderr.write("[proxy] 构造 ProxyAgent 失败，退回全局 fetch\n");
    return cached;
  }
  cached = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, { ...(init ?? {}), dispatcher } as RequestInit)) as typeof fetch;
  if (env.LINGMING_DEBUG_ENV === "1") {
    const line = `[proxy] ProxyAgent 接管：${proxyUrl.replace(/\/\/[^@]*@/, "//**@")}\n`;
    process.stderr.write(line);
    appendDiagnostic(env, line);
  }
  return cached;
}

/** 把诊断行追加到系统 TEMP 下的 lingming-fetch.log（与 runner.ts 的诊断层共用一份日志） */
function appendDiagnostic(env: NodeJS.ProcessEnv, line: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require("node:path") as typeof import("node:path");
    fs.appendFileSync(path.join(env.TEMP || env.TMP || ".", "lingming-fetch.log"), line, "utf8");
  } catch {
    /* 诊断失败不影响作答 */
  }
}

/** 仅测试用：清掉缓存的 fetch */
export function resetProxyFetch(): void {
  cached = undefined;
}
