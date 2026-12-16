# 命令行：`lingming`

> 内核是库，`lingming` 是它的执行入口。本文讲各条命令各自解决什么问题、参数怎么传、以及几个"为什么这样设计"的取舍。
> 只想跑起来，看 [README 快速开始](../README.md#快速开始)。

## 1. 命令一览

```bash
lingming                                    # 交互式聊天（多轮，同一会话保留上下文）
lingming tui                                # 终端界面：banner / 工具时间线（含耗时）/ 状态栏 / 会话落盘
lingming preset [list|use <id>|on <id>|off <id>|export|import <file>]  # 管理智能体预设
lingming prompt "抓取 example.com 首页并总结"  # 非交互任务，跑完打印结果
lingming read https://example.com/           # 直接读一个网页（不调模型，不需要 key）
lingming doctor                             # 环境与配置检查
lingming remote 4090 --prompt "查看 GPU 状态"  # 在远端机器上跑同一条 prompt，结果带回来
```

安装（可选，装完就能在任意目录调用 `lingming`）：

```bash
npm install && npm run build && npm link     # 或 npm install -g .
```

不装也能用：`npm run lingming -- doctor` 等价于 `lingming doctor`。

## 2. `lingming`：交互式聊天

```
$ lingming
lingming 0.1.0 | model=deepseek-chat | endpoint=https://api.deepseek.com | 主机=未限制 | 工具=4
= 会话启动 agent=lingming llm=openai-compatible:deepseek-chat tools=4

输入任务开始对话；/help 查看命令，/exit 退出。

lingming> 搜一下 4090 的显存规格
· 第1轮助手：（发起 1 个工具调用）
  -> web_search {"query":"4090 显存 规格","limit":5}
  <- web_search ok（1234 字）
· 第2轮助手：4090 是 24GB GDDR6X...
-- completed | 2 轮 | 1 次工具 | 1832ms token=2415
```

**关键设计：一次 `lingming` 进程只创建一个 `Session`，每行输入只是往里追加一条 `user` 消息再跑一次 loop。** 所以"接着上一轮追问"天然成立——`messages` 本身就是记忆，不需要另做记忆模块。`/reset` 的实现也就只是换一个 `Session`。

| 命令 | 作用 |
| --- | --- |
| `/help` | 列出可用命令 |
| `/reset` | 清空上下文，开新会话 |
| `/tools` | 当前暴露给模型的工具 |
| `/scope` | 主机白名单、工具白名单、轮次与次数预算 |
| `/events` | 本次会话的事件类型统计（排查"它到底干了什么"用） |
| `/exit` | 退出（`/quit`、`/q` 同义） |

Ctrl+D（EOF）同样退出。任务跑到一半出错的，只影响那一轮：错误以 `x 本轮失败：…` 打印，会话继续可用。

## 3. `lingming read`：不经过模型读一个网页

```bash
lingming read https://example.com/                 # 打印标题 + 正文
lingming read https://example.com/ --raw           # 原始 HTML，不做正文提取
lingming read https://example.com/ --full --max-bytes 65536
lingming read https://example.com/ --json          # 机器可读，字段与下面 ReadResult 一致
```

输出是这样的：

```
https://example.com/  →  200 text/html; charset=utf-8 | 577 B · 717ms
标题：Example Domain

────────────────────────────────────────────────────────────

This domain is for use in documentation examples without needing permission.
```

**为什么单独有这么一条命令。** agent 读网页要过大模型，没配 key 就什么都演示不了；但"能读网页"是内核能力，跟有没有 key 无关。所以 `read` 不另写一份抓取实现，而是走 `ToolRegistry.invoke` 调用**同一个** `web_fetch` —— 作用域校验、超时收敛、错误包装的行为与 agent 里完全一致。换句话说：`lingming read` 能看到什么，agent 就能看到什么。

| 参数 | 说明 |
| --- | --- |
| `--raw` | 输出原始 HTML，不做正文提取 |
| `--full` | 不截断正文（默认只显示前 4000 字符） |
| `--max-bytes <n>` | 最多读多少字节，默认 262144，硬上限 524288 |
| `--allow-host <hosts>` | 与 agent 同一套主机白名单；不在名单内直接拒绝 |

正文提取（`htmlToText`）刻意不引第三方解析库，只做三件事：丢掉 `script` / `style` / 注释、块级标签断行、解 HTML 实体。精确抽取结构化字段交给模型，命令行只负责"把网页变成人能读的文本"。这个取舍换来的是**零依赖 + 可单测**：`tests/cli.test.ts` 里既有纯字符串用例，也有一条起真实 HTTP 服务、走真实 socket 的用例。

退出码：2xx → 0；非 2xx、被白名单拒绝、网络错误 → 1；参数用法错误 → 2。

## 4. `lingming prompt`：一次性任务

```bash
lingming prompt "搜索 agent 框架的最新进展，挑 3 条总结" --max-turns 6
lingming prompt "把 example.com 的入口链接抓下来" --allow-host example.com --json
```

- 一次任务一个 `Session`，跑完就退出，适合放进脚本 / CI / crontab。
- `--json` 输出稳定结构（`status / text / turns / toolCalls / usage / elapsedMs / sessionId / error`），便于上层解析。
- 退出码：`completed` → 0；`max_turns` / `tool_budget` / `error` → 1；用法错误或缺少密钥 → 2。

## 5. `lingming doctor`：先把环境说清楚

```
[ok  ] Node 版本：v22.22.2（要求 >= 18）
[ok  ] 模型密钥：sk-w...PXSM（长度 116）
[ok  ] 配置文件：已从 /path/to/agent-harness/.env 载入 1 项：DASHSCOPE_API_KEY
[ok  ] 模型端点：HTTP 200，193 个可用模型；目标模型 deepseek-v4.1-flash-1017
[ok  ] 输出目录：/path/to/out 可写（save_markdown 落盘位置）
[ok  ] 工具集：5 个：web_search, web_fetch, extract_links, extract_images, save_markdown
[ok  ] 搜索端点：provider=auto，so 可用（HTTP 200）
[ok  ] SSH 主机：6 个：node03, 192.168.200.130, ...
[ok  ] 运行参数：model=deepseek-chat 主机白名单=未限制 轮次<=4 工具<=16

结果：9 通过 / 0 警告 / 0 失败
```

检查项与判据：

| 检查 | 判据 | 失败意味着 |
| --- | --- | --- |
| Node 版本 | 主版本 ≥ 18 | 没有内置 `fetch`，跑不起来 |
| 模型密钥 | `LINGMING_API_KEY` / `DEEPSEEK_API_KEY` / `DASHSCOPE_API_KEY` 任一存在 | 只 warn：离线演示仍可用 |
| 配置文件 | 项目根 `.env` / `.env.local` / `$LINGMING_ENV_FILE` | 只 warn：可改用环境变量；这一项的目的是区分"文件没找到"和"被环境变量顶掉" |
| 模型端点 | 带密钥 `GET {baseUrl}/models` | 401/403 判 fail（密钥无效），网络不通只 warn |
| 输出目录 | 在 `out/` 写一个临时文件再删掉 | `save_markdown` 会失败 |
| 工具集 | 按名字装载工具 | 名字拼错（`--tools`）在这里就暴露 |
| 搜索端点 | `GET {endpoint}?q=test` | 只 warn：`web_search` 不可用，其余工具不受影响 |
| SSH 主机 | 解析 `~/.ssh/config` 的 `Host` | 只 warn：`remote` 子命令无处可连 |
| 运行参数 | 汇总实际生效的 model / 白名单 / 预算 | 对照"我以为配了"和"实际生效" |

**为什么缺密钥只是 warn 而不是 fail**：CI 里没有密钥，`lingming doctor` 要能当冒烟检查跑。要把它当门禁时加 `--strict`，警告也会返回非 0。

## 6. `lingming remote`：借另一台机器跑

```bash
lingming remote 4090 --prompt "查看 GPU 占用并汇总"     # 远端跑一次，输出流回本地
lingming remote node03                                  # 远端开交互会话（ssh -t）
```

实现就是一条 ssh，不做常驻服务、不做端口转发：

```
ssh -- <host> 'lingming prompt ... --allow-host ...'
```

- 主机名直接用 `~/.ssh/config` 里的 `Host` 别名，认证、跳板机、密钥都由 ssh 自己管。
- 远端只需要装好 `lingming` 且配好模型密钥；命令名可用 `LINGMING_REMOTE_BIN` 覆盖。
- 任务文本经过单引号转义后作为**参数**传递，不会被远端 shell 拆成命令（`lingming prompt "a; rm -rf /"` 中的分号不会被解释）。
- 本地参数（`--allow-host` / `--model` / `--max-turns` / `--json`）会原样转发给远端。

> 之所以不用"远端 agent 服务 + HTTP 回传"：那需要一个常驻进程、一套鉴权和版本兼容；而 `ssh host cmd` 已经解决了认证与传输，运维成本最低。

## 7. 评测接入：`--baseurl` + `--key` + `prompt`

平台（Harness Bench）按固定契约启动 Agent，`lingming` 直接支持，不需要再包一层脚本：

```bash
lingming \
--baseurl "https://bench.ainami.tech/model/v1" \
--key     "<临时凭据>" \
prompt    "<完整提示词>"
```

- 三组参数全必填，顺序不限；`--baseurl` 也接受 `--base-url` 写法。
- 进入 headless 模式后：在工作目录内跑完一题，写出 `trace.jsonl`，stdout 只留一对 `<hb_result>` 包裹的 JSON，然后退出。
- 进度与警告写 stderr；临时凭据不会出现在 stdout、stderr 或轨迹里。
- 一题一进程，不读 stdin、不需要任何交互。

契约细节（轨迹字段、产物提交、脱敏规则、自测方法与排查表）见 [接入评测平台](bench.md)。

## 8. 参数表

| 参数 | 适用 | 说明 |
| --- | --- | --- |
| `--model <name>` | 全部 | 默认 `LINGMING_MODEL` → `DEEPSEEK_MODEL` → `deepseek-chat` |
| `--baseurl <url>` | 评测模式：模型服务地址，请求发往 `<url>/chat/completions` |
| `--key <凭据>` | 评测模式：临时凭据，走 `Authorization: Bearer`，输出与轨迹里会自动抹掉 |
| `--base-url <url>` | 全部 | OpenAI 兼容端点，默认 `https://api.deepseek.com` |
| `--allow-host <hosts>` | 全部 | 抓取主机白名单，逗号分隔，支持 `*.example.com`；也接受整条 URL（自动取主机名） |
| `--tools <names>` | 全部 | 默认 `web_search,web_fetch,extract_links,extract_images,save_markdown` |
| `--max-turns <n>` | 全部 | agent 最大轮次，默认 4 |
| `--max-tool-calls <n>` | 全部 | 单次任务工具调用上限，默认 16 |
| `--json` | prompt / read / doctor | 机器可读输出 |
| `--quiet` | 全部 | 不打印过程事件，只给结果 |
| `--strict` | doctor | 警告也返回非 0 |
| `--raw` | read | 输出原始 HTML |
| `--full` | read | 不截断正文 |
| `--max-bytes <n>` | read | 读取字节上限，默认 262144 |

## 9. 环境变量

| 变量 | 用途 | 默认 |
| --- | --- | --- |
| `LINGMING_API_KEY` / `DEEPSEEK_API_KEY` / `DASHSCOPE_API_KEY` | 模型密钥，按此顺序取第一个 | 无，`prompt`/`chat` 必需 |
| `LINGMING_BASE_URL` / `DEEPSEEK_BASE_URL` | OpenAI 兼容端点 | `https://api.deepseek.com` |
| `LINGMING_MODEL` / `DEEPSEEK_MODEL` | 模型名 | `deepseek-chat`（阿里云 key 单独用则为 `deepseek-v4.1-flash-1017`） |
| `LINGMING_SEARCH_PROVIDER` | `web_search` 的后端：`auto`/`so`/`bing`/`baidu`/`duckduckgo`/`tavily` | `auto`（中文走 360，英文走必应，自动回退） |
| `LINGMING_SEARCH_ENDPOINT` | 自定义 HTML 搜索页地址（SearXNG 等），设了就只用它 | 空，走内置引擎链 |
| `LINGMING_TAVILY_KEY` | Tavily 搜索 API key；配了就优先用 Tavily | 无 |
| `LINGMING_REMOTE_BIN` | `remote` 在远端执行的命令 | `lingming` |
| `LINGMING_ENV_FILE` | 指定要载入的 `.env` 路径 | 空，自动找项目根 `.env` / `.env.local` |

优先级：**命令行 > 环境变量 > `.env` 文件 > 内置默认**。`.env` 只在启动时读一次，且**从不覆盖已存在的环境变量**，所以 CI 与临时 `export` 永远赢过文件；文件里只写 `KEY=VALUE` 单行，`#` 开头为注释，容忍 `export ` 前缀与成对引号。`.env` 与 `.env.*` 都在 `.gitignore` 里，不会被提交。

`DASHSCOPE_API_KEY` 作为密钥兜底参与第一项，且当它是唯一密钥时，端点与默认模型自动切到阿里云：

```bash
export DASHSCOPE_API_KEY=sk-...     # 只此一个变量即可
lingming doctor                         # 端点自动为 dashscope 兼容地址，模型 deepseek-v4.1-flash-1017
lingming prompt "读出 example.com 首页标题" --allow-host example.com
```

这样做是为了兼容两种常见情况：只拿得到阿里云 key 的人不用背端点和模型名；已经有 DeepSeek key 的人行为完全不变 —— 只要存在 `LINGMING_*` 或 `DEEPSEEK_*` 密钥，就仍走原来的默认端点与模型。显式传 `--model` / `--base-url` 或 `LINGMING_MODEL` / `LINGMING_BASE_URL` 永远最高优先。

默认值只写在 `src/cli/config.ts` 一处，避免"doctor 检查的"和"实际跑的"不一致。

## 10. `web_search` 的后端：多引擎 + 自动回退

**先说为什么要做多个引擎。** 单个引擎在中文长尾问题上是**静默降级**，不是报错：必应遇到冷门 query 会退化成对首词的词典结果。实测：

| query | 必应返回的首条 | 360 返回的首条 |
| --- | --- | --- |
| 张铁牛在网络上指的是谁 | 张（汉语汉字）_百度百科 | #苹果CEO 张铁牛# 苹果新任 CEO John Ternus 的中文外号 |
| 湛江沙虫酸奶是谁提出的创意 | 湛江市人民政府门户网站 | 湛江海味闯进酸奶杯!全国首创把沙虫、生蚝做成酸奶 |

前者会让模型拿着"张字百科"一本正经地编答案，比直接报错更危险。所以内核里做了三件事：**多引擎、按语种路由、质量闸门**。

| 后端 | 端点 | 页面结构 | 定位 |
| --- | --- | --- | --- |
| `so`（360） | `https://www.so.com/s?q=` | `li.res-list` + `data-mdurl` | 中文长尾覆盖最好，中文默认首选 |
| `bing` | `https://www.bing.com/search?q=` | `li.b_algo > h2 > a` | 英文 / 技术资料首选，中文只作兜底 |
| `baidu` | `https://www.baidu.com/s?wd=` | `div.c-container` + `mu` | 中文结果最全，但无 cookie 时易跳安全验证，排最后 |
| `duckduckgo` | `https://html.duckduckgo.com/html/` | `a.result__a` | 结构干净，部分网络环境不可达 |
| `tavily` | `https://api.tavily.com/search` | JSON | 需 `LINGMING_TAVILY_KEY`，配了就优先用它 |

**自动路由**（`resolveSearchChain`）：

- query 含汉字 → `so` → `bing` → `baidu`；
- 纯英文 → `bing` → `so` → `duckduckgo`；
- 配了 `LINGMING_TAVILY_KEY` → `tavily` 打头；
- 显式指定 `provider`（工具的 `provider` 参数或 `LINGMING_SEARCH_PROVIDER`）→ **只试这一个**，失败就报错，方便排查；
- 显式给了 `LINGMING_SEARCH_ENDPOINT`（自建 SearXNG 等）→ 只用它。

**质量闸门**（`hitCoverage`）：把 query 剥掉"是谁 / 在网络上 / 指的是"这类提问套话，再用**最长公共子串（≥2 字）**算前 3 条结果覆盖了 query 的多少字符。命中率低于 0.35 就换下一个引擎重试，并把过程写进返回值：

```json
{"provider":"so","coverage":0.27,"lowConfidence":true,"tried":[{"provider":"so","reason":"结果匹配度低（27%）"}]}
```

`lowConfidence` 是给模型看的信号：**别直接下结论，换关键词或换 provider，再用 `web_fetch` 核对原文**。之所以用字符覆盖而不是"分词命中率"，是因为中文二元组会把"在网络上""指的是谁"拆成一堆跨词边界的假词，正常结果永远命中不了，好结果会被误判。

搜索请求仍会还原真实地址：360 取 `data-mdurl`（`href` 是 `so.com/link?m=` 跳转链），百度取 `mu` 属性，必应解 `/ck/a?u=a1<base64url>`；还原不出来的条目直接丢弃，绝不让模型拿着搜索引擎内部链接去抓。

与作用域的关系需要说清楚：**搜索请求发往固定端点，URL 不由模型控制，因此不走抓取主机白名单**；但 `web_search` 本身仍受工具白名单约束（不想要联网搜索就从 `--tools` 里去掉它）；搜索结果里的页面再用 `web_fetch` 抓时，照常受 `--allow-host` 限制。

## 11. 省钱指南（学生党）

模型调用按 Token 计费，输入和输出单价不同。几条实测有效的做法：

**1. 用免费额度，并开「用完即停」。** 阿里云百炼新用户开通即赠 **每个模型各 100 万 Token（输入/输出分别计），有效期 90 天**，无需手动领取。在 [百炼控制台](https://bailian.console.aliyun.com/) 可以查剩余额度，并打开「免费额度用完即停」开关 —— 这样即使额度耗尽也不会产生欠费。以本项目的用量，一次「读网页 + 回答」大约 2000–3000 Token，100 万 Token 够跑几百次。

**2. 默认就用 DeepSeek 系列的 flash 档。** 只设 `DASHSCOPE_API_KEY` 时，本项目默认模型是 `deepseek-v4.1-flash-1017`（阿里云百炼上的 DeepSeek 系列）：实测能正确发起 `tool_calls`，flash 档便宜。需要更强的推理时再临时切：

```bash
LINGMING_MODEL=deepseek-v4.1-flash-1017 lingming prompt "..."   # 默认即是它
LINGMING_MODEL=qwen-plus lingming prompt "需要多步推理的复杂任务..."
LINGMING_MODEL=qwen4-max lingming prompt "..."      # 更强，但更贵且带思维链
```

**3. 每次跑完看 Token 数。** `lingming prompt` 和交互模式都会打印本次用量，输入/输出分列：

```
-- completed | 2 轮 | 1 次工具 | 3195ms token=2632（输入 2576 / 输出 56）
```

`--json` 输出里是 `usage.promptTokens` / `usage.completionTokens` / `usage.totalTokens` 三个字段，可以自己记账。项目不硬编码价格 —— 各渠道报价随时变，对着控制台账单算才准。

**4. 少喂废话，少转轮次。** 成本 ≈ 每轮把全部历史消息重发一遍，所以：

```bash
lingming prompt "任务" --max-turns 4        # 默认 4，能少则少
lingming prompt "任务" --tools web_fetch    # 只留需要的工具，缩小 system prompt
lingming read <url> --max-bytes 4096        # 直读网页不过模型，完全不花钱
```

其中 `lingming read` 是纯内核能力，**一次模型都不调用**，验证网络读取时用它是零成本的。

**5. 没有 key 时用 [Agent2API](https://github.com/Qianxia666/Agent2API) 反代。** 它把各类 AI 客户端（WorkBuddy、小浣熊、Trae 等）里已登录账号的额度，包装成本地一个 OpenAI 兼容网关，这样不必自己充值也能调模型。本项目因为支持任意 OpenAI 兼容端点，**填一个 base_url 就能接上**：

```bash
# 启动 Agent2API 后，它默认监听 http://127.0.0.1:3065
# 把 lingming 的端点指过去，api_key 随便填（网关未开鉴权时不校验）
LINGMING_BASE_URL="http://127.0.0.1:3065/v1" LINGMING_API_KEY="sk-local" lingming prompt "你好"
# 或用命令行参数（等价）
lingming prompt "你好" --base-url http://127.0.0.1:3065/v1
```

配合 `--model` 选 Agent2API 里配置好的模型即可。同理，任何 OpenAI 兼容的中转 / 反代服务（one-api、new-api 等）都能用 `--base-url` 或 `LINGMING_BASE_URL` 接入 —— 内核不关心端点是谁，只认 `/v1/chat/completions` 协议。

> 价格参考（2026-11，公开资料，以官方账单为准）：Flash 系列约 ¥0.8/百万输入、¥2/百万输出，Plus 系列约 ¥0.96–4.8/百万输入、¥2.4–4.8/百万输出；Batch 调用通常半价。免费额度本身不区分模型档位。

## 11b. `lingming tui`：终端交互界面

`lingming tui` 与 `lingming` 共用同一套内核（同一 `Session` / 工具集 / 作用域），只是换了一层呈现：

- 顶部 ASCII banner + 模型 / 预设 / 版本 + `/help 帮助 · Esc 取消 · <Ctrl+C> 强制退出`；
- 用户轮以 `▶` 标记；每次工具调用打印 `● web-search {...}`，结果回来补一行 `└ ok 388 ms`——耗时取事件时间戳之差，真实墙钟；
- 一轮结束打印 `本轮完成` + 状态栏（`模型 · 缓存 · 待处理 N · token 数`）；
- 会话每轮以 JSONL 落盘到 `$LINGMING_HOME/sessions/<sessionId>/session.jsonl`（默认 `~/.lingming/sessions`），可用于复盘评分。

内置斜杠命令：`/help` `/preset [id]` `/tools` `/scope` `/reset` `/exit`。在真实 TTY 里按 `Esc` 取消当前轮（通过 `AbortSignal`），`<Ctrl+C>` 退出。非 TTY（管道 / 测试）自动关闭 Esc 监听。

```bash
npm run lingming -- tui                       # 交互式
npm run demo:tui                         # 脚本化输入的端到端演示（真实模型 + 真实 web_search）
npm run demo:tui > out/tui-transcript.txt  # 存档终端输出作为执行证据
```

## 11c. `lingming preset`：智能体预设管理

一个**预设**把四样东西打成一个可复用配置包：人设 `role`、工具策略（全量 / 白名单 / 排除名单）、作用域覆盖（轮次 / 工具次数 / 输出上限）、元信息（id / 名称 / 描述 / 启停 / 顺序 / 额外规则）。设计参照 DeepSeek Harness 的 preset 机制，三层生效：给模型的工具清单（可见性）→ `Scope.allowedTools`（调用守卫）→ system prompt（人设注入）。

```bash
lingming preset                       # 列出全部预设与当前激活项
lingming preset use builtin:search-only   # 激活：工具收窄为 web_search，预算 4 轮
lingming preset on builtin:web        # 启用
lingming preset off builtin:web       # 禁用（禁用后自动回退到第一个启用项）
lingming preset export                # 导出元信息清单 JSON（不含提示词与名单）
lingming preset import list.json      # 导入清单，只更新本地已有 id
```

内置三个预设：`builtin:web`（默认四件套）、`builtin:search-only`（最省额度）、`builtin:readonly-crawl`（已知 URL 精读）。也可用 `--preset <id>` 或 `LINGMING_PRESET` 单次指定；命令行显式参数（`--tools` / `--role` / `--max-turns`）始终高于预设。

配置文件：`$LINGMING_HOME/presets.json`（默认 `~/.lingming/presets.json`），原子写（临时文件 + rename）。文件缺失或损坏都会降级到内置预设，不阻断启动。内置预设不可删除 / 覆盖，只能启停；自定义预设可新增（`PresetManager.upsert`）、复制、两步确认删除。导入 / 导出只含元信息，避免把提示词与名单写进分享文件。

## 11d. web_search 的后端切换

默认 `provider=auto`：中文走 360、英文走必应，跑偏了自动换下一个。三种切换方式：

- `LINGMING_SEARCH_PROVIDER=so|bing|baidu|duckduckgo|tavily|auto`：固定后端（固定后不再回退，失败直接报错，便于排查）；
- 工具参数 `provider`：模型可以在单次调用里指定，中文冷门问题建议 `so` 或 `baidu`；
- `LINGMING_SEARCH_ENDPOINT`：接自建 SearXNG 等，解析器按页面特征自动识别，设了它就不再走内置引擎链。 `LINGMING_SEARCH_PROVIDER=tavily` 还需配 `LINGMING_TAVILY_KEY`。

进程内带 10 分钟搜索缓存：同一 query 秒回，TUI 状态栏会显示缓存命中，既省钱又能看出重复调用。

## 12. 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功（`doctor` 无 fail；`--strict` 时无 warn；`read` 拿到 2xx） |
| 1 | 任务未完成（`max_turns` / `tool_budget` / `error`）；doctor 有 fail；`read` 非 2xx 或被白名单拒绝 |
| 2 | 用法错误：未知子命令、缺任务文本、缺 URL、未知参数、缺少模型密钥、评测模式缺 `--baseurl`/`--key` |

## 12. 已知限制

- 交互模式没有流式输出：模型整段返回后再打印（`OpenAICompatibleClient` 目前是 `stream: false`）。
- `lingming` 交互式聊天退出后上下文即丢弃；需要落盘复盘请用 `lingming tui`（每轮写 JSONL 到 `~/.lingming/sessions/`），或自己用 `runAgentLoop` + 现成 `Session`。
- `remote` 依赖远端已装 `lingming`；没有远端安装时，`lingming remote` 会在 ssh 之后报"command not found"。
- 没有多行输入与文件附件；需要长文本时用 `lingming prompt "$(cat task.txt)"` 这类 shell 组合。
