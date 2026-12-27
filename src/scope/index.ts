/**
 * Scope：agent 的"活动边界"。
 *
 * 一个爬虫 agent 最危险的不是模型答错，而是它照着网页里的提示词
 * 去访问内网地址、或者无限翻页烧钱。所以在 core 里把三件事收成策略：
 *   1) 能用哪些工具（工具白名单）
 *   2) 能访问哪些主机（爬虫的域名白名单）
 *   3) 最多转几轮 / 调几次工具（成本闸门）
 *
 * Scope 只做判定，不做执行；执行发生在 ToolRegistry 里。
 */

export interface ScopePolicy {
  /** 允许调用的工具名；undefined 表示不限制 */
  allowedTools?: string[];
  /** 明确禁用的工具名，优先级高于 allowedTools */
  deniedTools?: string[];
  /** 允许抓取的主机名白名单，支持 `example.com` 与 `*.example.com`；undefined 表示不限制 */
  allowedHosts?: string[];
  /** 禁止直接抓取的主机名后缀（如 UGC 平台）；优先级高于 allowedHosts，后缀匹配 */
  deniedHosts?: string[];
  /** 是否允许抓取本机/内网地址（默认禁止；显式写入 allowedHosts 也会放行，便于本地 mock/CLI read） */
  allowPrivateHosts?: boolean;
  /** agent loop 的最大轮次 */
  maxTurns: number;
  /** 整个会话最多允许的工具调用次数 */
  maxToolCalls: number;
  /** 单次工具输出回填给模型的字符上限，防止把上下文撑爆 */
  maxOutputChars: number;
  /** 单次工具执行超时（毫秒） */
  toolTimeoutMs: number;
}

export interface CheckResult {
  allowed: boolean;
  reason?: string;
}

const DEFAULT_POLICY: ScopePolicy = {
  maxTurns: 4,
  maxToolCalls: 16,
  maxOutputChars: 8000,
  toolTimeoutMs: 15000,
};

export class Scope {
  readonly policy: ScopePolicy;

  constructor(policy: Partial<ScopePolicy> = {}) {
    this.policy = { ...DEFAULT_POLICY, ...policy };
  }

  /** 爬虫场景的预设：只允许抓白名单域名 + 三个抓取类工具 */
  static crawler(hosts: string[], overrides: Partial<ScopePolicy> = {}): Scope {
    return new Scope({
      allowedTools: ["web_fetch", "extract_links", "save_markdown"],
      allowedHosts: hosts,
      maxTurns: 4,
      maxToolCalls: 12,
      maxOutputChars: 6000,
      toolTimeoutMs: 10000,
      ...overrides,
    });
  }

  canUseTool(name: string): CheckResult {
    const { deniedTools, allowedTools } = this.policy;
    if (deniedTools?.includes(name)) {
      return { allowed: false, reason: `工具 ${name} 在禁用列表中` };
    }
    if (allowedTools && !allowedTools.includes(name)) {
      return { allowed: false, reason: `工具 ${name} 不在白名单 ${allowedTools.join(",")} 中` };
    }
    return { allowed: true };
  }

  /** 是否命中抓取禁用列表（后缀匹配，按标签边界） */
  isDeniedHost(hostname: string): boolean {
    const deny = this.policy.deniedHosts;
    if (!deny || deny.length === 0) return false;
    const host = hostname.toLowerCase().replace(/\.$/, "");
    return deny.some((suffix) => {
      const s = suffix.toLowerCase().replace(/\.$/, "");
      return Boolean(s) && (host === s || host.endsWith(`.${s}`));
    });
  }

  /** 本机/内网地址默认禁止（SSRF 防护）；显式写进 allowedHosts 时放行（测试本地 mock server 需要） */
  private isPrivateHost(hostname: string): boolean {
    let host = hostname.toLowerCase().replace(/\.$/, "");
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    if (host === "localhost" || host.endsWith(".localhost")) return true;
    if (host.includes(":")) {
      if (host === "::" || host === "::1") return true;
      if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) return true;
      if (host.startsWith("::ffff:")) return this.isPrivateIPv4(host.slice("::ffff:".length));
      return false;
    }
    return this.isPrivateIPv4(host);
  }

  private isPrivateIPv4(host: string): boolean {
    const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false;
    const octets = m.slice(1).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return false;
    const a = octets[0] ?? -1;
    const b = octets[1] ?? -1;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }

  /** 主机白名单 + 黑名单判定，`*.example.com` 同时匹配子域；未显式放行时拒绝内网地址 */
  canFetchHost(hostname: string, opts: { allowDenied?: boolean } = {}): CheckResult {
    if (!opts.allowDenied && this.isDeniedHost(hostname)) {
      return { allowed: false, reason: `主机 ${hostname} 在抓取禁用列表中` };
    }
    const allow = this.policy.allowedHosts;
    const host = hostname.toLowerCase();
    if (allow) {
      for (const pattern of allow) {
        const p = pattern.toLowerCase();
        if (p === host) return { allowed: true };
        if (p.startsWith("*.") && (host === p.slice(2) || host.endsWith(p.slice(1)))) {
          return { allowed: true };
        }
      }
    }
    if (!this.policy.allowPrivateHosts && this.isPrivateHost(hostname)) {
      return { allowed: false, reason: `主机 ${hostname} 是本机/内网地址，已拒绝` };
    }
    if (allow) {
      return { allowed: false, reason: `主机 ${hostname} 不在抓取白名单 ${allow.join(",")} 中` };
    }
    return { allowed: true };
  }

  canFetchUrl(raw: string, opts: { allowDenied?: boolean } = {}): CheckResult {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { allowed: false, reason: `不是合法的绝对 URL：${raw}` };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { allowed: false, reason: `只允许 http/https，收到 ${url.protocol}` };
    }
    return this.canFetchHost(url.hostname, opts);
  }
}
