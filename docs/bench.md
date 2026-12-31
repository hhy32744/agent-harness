# 接入评测平台（headless）

平台（Harness Bench）按固定契约启动 Agent：**一次一题、无交互、跑完退出**。
`lingming` 用同一条命令同时满足「交互工具」和「评测程序」两种身份，不需要额外写包装脚本。

```bash
lingming \
--baseurl "https://bench.ainami.tech/model/v1" \
--key     "<临时凭据>" \
prompt    "核对发票金额和清单是否一致。
![附件 1](https://example.org/invoice.png)
[附件 2](https://example.org/items.csv)"
```

- `--baseurl`：模型服务地址，请求发往 `<baseurl>/chat/completions`。
- `--key`：临时凭据，走 `Authorization: Bearer`；**不会出现在任何输出、日志或轨迹里**。
- `prompt`：固定子命令，后面只接一个字符串。空格、引号、换行、Markdown 附件链接都原样保留。
- 三组参数全必填，顺序不限（解析器扫全量 argv），也不需要额外传模型名或交互选项。

装到 PATH 一次即可：

```bash
cd agent-harness && npm run build && npm link
# 之后 Runner 里直接写 -- lingming
```

## Windows：Runner 需要一个真正的 `.exe`

`npm link` 在 Windows 上生成的是 `.cmd` shim，而 Runner 是 Go 写的，直接用 CreateProcess
启动一个可执行文件，不经过 shell —— `.cmd` 会被拒绝（"不是有效的 Win32 应用程序"）。

所以项目额外产出一个真正的 PE 入口：

```bash
npm run build && npm run build:exe     # 生成 ./lingming.exe
```

它是 Node 官方 SEA 的转发壳：里面只有几十行"把参数转给同目录 build/ 入口"的代码，
所以 `npm run build` 之后 exe 立刻用上新代码，不必重新打包。

跑分时用**路径**而不是命令名：

```bash
harness-bench run --data-id <bench@version> -- ./lingming.exe
# 或绝对路径；路径含空格时用双引号包住
```

`-- lingming`（命令名）在 Windows 上会命中 `.cmd`，不要这样写。

## 输出

stdout 只有一对标记，标记内是一个 JSON 对象；所有进度、警告都走 stderr。

```
[bench] status=completed turns=2 tools=1 files=1 trace=5 条 83ms
<hb_result>
{
  "answer": "19 与 23 的和是 42，已写入 answer.txt。",
  "outputs": [{"path": "answer.txt", "content": "answer.txt（2 字节）：42"}],
  "trace": "C:\\Users\\hhy\\AppData\\Local\\Temp\\bench-run-1\\trace.jsonl"
}
</hb_result>
```

- `answer`：最终答复（字符串，≤ 1 MiB）。模型若在正文里粘贴了凭据或签名链接，这里也会被脱敏。
- `outputs`：本次工作目录内新增/被工具写过的普通文件，`path` 用相对路径、`content` 是必填的文字简介。
- `trace`：轨迹文件的**绝对路径**，扩展名 `.jsonl`。

退出码：**只要结果块完整输出就返回 0**。平台的 Runner 见到非零会直接判 `agent_failed`，
连答案都不评分；"答得不好"至少还能拿 accuracy 的分。只有连结果块都交不出去（例如工作目录不可写）才返回 1。

## 模型名怎么定

平台说「模型由平台指定」，但请求体里仍要带 `model` 字段。取值顺序：

1. `--model` / `LINGMING_BENCH_MODEL` / `LINGMING_MODEL`；
2. 向 `<baseurl>/models` 探测一次，取列表里的第一个 id（5 秒超时，失败不阻塞）；
3. 都拿不到就填 `default` —— 平台按临时凭据路由时通常忽略该字段。

探测失败只会在 stderr 留一行警告，不会影响作答。

## 轨迹规范

`trace.jsonl` 写在工作目录，UTF-8、每行一个完整 JSON、无空行、无 BOM。

```json
{"seq":0,"turn":0,"time":1796867509620,"role":"system","content":"你是 lingming，..."}
{"seq":1,"turn":1,"time":1796867509621,"role":"user","content":"求 19 与 23 的和，并把结果写入 answer.txt。"}
{"seq":2,"turn":1,"time":1796867509629,"role":"assistant","content":""}
{"seq":3,"turn":1,"time":1796867509630,"role":"tool","name":"write_file","arguments":{"path":"answer.txt","text":"42"},"result":"{\"path\":\"answer.txt\",\"bytes\":2}"}
{"seq":4,"turn":2,"time":1796867509634,"role":"assistant","content":"19 与 23 的和是 42，已写入 answer.txt。"}
```

实现上的几个要点：

- `seq` 从 0 连续；`time` 是 Unix 毫秒；系统提示 `turn=0`，用户提示与首轮助手都记 `1`。
- 只调工具时 `assistant.content` 是空串 —— 这是协议允许的，不要删掉这一行，否则轮次对不上。
- 每次工具调用**在同一条记录里**写 `name` / `arguments`（对象）/ `result`（字符串）。
- 工具被 scope 拒绝、超时、参数非法也都会记一条 `role=tool`，`result` 是模型能读的错误文本。
- 超过 3.8 MiB 后停止追加（平台上限 4 MiB），宁可少记也不写半行；丢弃数量会在 stderr 说明。
- **单条正文 / 结果按 UTF-8 截断到 6000 字节**。抓一次网页就是十几 KB HTML，不截断会被平台判 `invalid tool trace` —— 这是实测踩过的坑。
- 不写 `end_time` / `source` 这类可选字段。文档说可以附带，但校验器对多余字段零容忍，而这些字段对评测没有价值。

## 附件与脱敏

提示词里 `![附件 N](链接)` 是图片，`[附件 N](链接)` 是普通文件。轨迹里**只保留编号**：

```
核对发票金额和清单是否一致。
[附件 1]
[附件 2]
```

发给模型的仍是原始链接（它需要去下载），但所有对外文本都过一遍脱敏器：

1. 整段 Markdown 附件语法 → `[附件 N]`；
2. 其余 URL 的签名查询串（`X-Amz-*`、`sig`、`token`、`Expires`…）→ 只留 `origin + path`；
3. `Bearer xxx` 与凭据原文 → `[REDACTED]`。

覆盖范围包括：stdout、stderr、轨迹的 `content` / `arguments` / `result`，以及最终的 `answer`。

## Token 与耗时预算

榜单先比准确率、再比总 token、最后比耗时，所以"答对"之后省 token 直接换排名。实测最大的浪费不是搜索，而是**把整页 HTML 灌给模型**：

- `web_fetch` 默认只回填正文（`htmlToText` 去脚本/样式/导航），默认 12000 字符、上限 40000，返回 `text` 而不是 `html`；
- `web_fetch` 遇到 PDF 时自动用 unpdf 抽取文本层并按普通长文缓存，可继续 `web_read` 或 `focus`；扫描件无文本层时返回明确提示；
- 提示词引导模型：直连返回 403/验证页/空壳页/正文过短或依赖 JS 时，对同一 URL 调一次 `web_fetch(render=true)` 走外部渲染（有次数上限，默认最多 2 次；配置了 Firecrawl 时可用 Firecrawl，但不会自动加入搜索链）；
- `read_file` 读取 PDF 附件时自动转文本，支持 `query` 只返回命中行及上下文；
- 需要原始 HTML（交给 `extract_links` / `extract_images`）时传 `raw: true`；
- 一页 20 万字节的 HTML ≈ 5 万 token，而同样的正文只有 3~5k token；更关键的是**每次请求都会重发整段上下文**，轮次越多成本越接近平方级；
- 因此默认轮次收到 10 轮、工具调用 20 次，并且提示词要求"能直接答就直接答、同一页不抓第二次"。

## 搜索：并行多引擎

题库以最近几天的新闻、网络梗为主，单引擎经常"静默降级"（必应把冷门 query 答成词典页），
所以 `web_search` 一次并行打多个后端：

- 中文 → 360 / 必应 / 百度；英文 → 必应 / 360；三家同时发，总耗时≈最慢的一个（实测 0.4~1.5s，原来是串行相加）；
- **实测只有 360 真能用**：必应静默降级（问"Apple CEO Tim Cook"给 Apple 官网首页），
  `www.bing.com` 常返回 0 字节空 body——这个"失败"反而是好事，失败了就不贡献候选；
  换 `cn.bing.com` 能拿到 10 条正文，但全是降级噪音，360 结果少时会补位把整题带偏，所以故意保持 www 域名。
  百度稳定撞安全验证（返回 3KB 验证页）；
- **360 翻页试过，默认关闭**：翻第 2 页候选能翻倍（MiniMax 题"上市开支"数据只在第 2 页出现），
  但整榜实测 85.71% → 71.43%、token +43%，候选变多后模型抓得更多反而被带偏。
  开关保留在 `deepPages` 选项里，默认 `[]`；
- 结果按四个信号打分排序：**标题命中**（权重最高）、**摘要命中**、**词块覆盖**（单字概念也算命中）、
  **跨引擎共识**（同一个 URL 被几家同时返回更可信），再叠加**域名先验**（gov/edu/百科/权威媒体加分，
  内容农场与站内问答降权）；同时按 URL 去重、同站最多 2 条，避免聚合站占满结果位；
- 标题整串复述 query 的"最新相关信息"聚合卡片会被压到内容页之后；
- **时效**：query 里出现"最新/最近/今年"这类相对时间词时，① 并行补一条「核心词 + 当前年份」的变体，
  和主搜索同时发、不额外占时间（只发前两个引擎）；② 结果里提到的最近年份越旧扣分越多，
  问"最新"却给 2023 年的旧文会沉下去；没写日期的结果保持中性，不因"没日期"被打压；
- 影视/短视频站（360kan、好看、抖音等）且标题是复述式的，直接沉底——这类页面对文字检索只有噪音；
- 所有引擎都没匹配上时，自动剥掉疑问词、用核心词再搜一轮（仅在低置信时触发，且已发过时效变体就不重复）；
- 每个后端 6 秒超时，失败/被反爬只记一条 `tried`，不影响其它家的结果；
- DuckDuckGo 在评测网络里长期不可达，已从自动链里移除（仍可 `provider=duckduckgo` 指定）。

## 多模态（图片附件）

平台的第一题就是「看索引卡作答」：答案线索只存在于像素里，纯文本 agent 搜多少次都只能猜。
所以图片走的是**视觉通道**，不是文件通道：

- 开跑前把 `![附件 N](链接)` 下载成 data URL，随第一条 user 消息以 `image_url`（`detail: high`）发给模型；
- 图片不会写进工作目录，也不该用 `fetch_to_file` / `read_file` 去读（读二进制只会报错），提示词里已经说明；
- 单张 ≤ 6 MiB、最多 4 张、合计 ≤ 12 MiB；下载失败的图片会在 user 消息里留一句说明，避免模型假装看过；
- **小的图（合计 ≤ 3 MiB）每轮都随消息重发**——第二轮回合模型本来已经看不到那张索引卡了，
  这是实测最容易丢分的地方；几 MB 的大图才退化为「仅首轮发送」，省 token；
- 模型若以 4xx 拒绝 `content` 数组，`VisionLLM` 自动退回纯文本，并在 `warning` 里说明；
  **网络抖动/5xx 不算拒绝**：先带图重试一次，仍失败才降级——否则一次超时会让整题失去视觉；
- 降级后 user 消息会补一句「图片无法查看」，提示词也要求模型如实说明，不许编造图中细节。

平台模型（`deepseek-v4.1-flash`）实测支持 `image_url`，一张索引卡连同问题约 336 prompt tokens。

### read_image 的视觉专用模型（可选）

网页里的图（折线图、榜单长图）走 `read_image` 工具读，它默认复用主模型做带图 OCR。
但主模型（`deepseek-v4.1-flash` 这类推理模型）读图时 reasoning 超长，会把 `content` 挤成空、
读图结果不稳定。可配置 `LINGMING_VISION_MODEL=<视觉模型名>`（如 `qwen3-vl-plus`）：
用同一个 baseUrl/apiKey/fetchImpl 只换 model 名构造一个视觉专用客户端，`read_image` 优先用它读图。

- 仍走平台代理，不绕过平台的「只允许平台模型地址」审计；
- **评测平台只下发单一 deepseek 模型时不要配**——配了也会因模型名被网关拒绝；
  未配置时自动回退主模型，行为与原来一致，零风险；
- 仅对「网页里的图」生效；题目附件图仍走上面 `VisionLLM` 通道，不受此变量影响。

## 轮次与收尾

- 默认 10 轮、20 次工具调用，可用 `LINGMING_BENCH_MAX_TURNS` / `LINGMING_BENCH_MAX_TOOL_CALLS` 调；
- **最后 2 轮会摘掉工具**（请求里 `tools: []`），并追加一句"预算即将用尽，立即作答"。
  看图题最容易犯的毛病就是"再核实一下"，一路抓到第 10 轮、最后一句答复都没有 ——
  实测两题都是这么丢分的，硬约束比提示词可靠；
- 内核在预算耗尽后还有一次"不带工具作答"的机会，两层叠加保证提交的 `answer` 不是空串。

## 生成的文件

评测题经常要求「把结果写进 answer.txt」。除了内核原有的 `save_markdown`，评测模式还挂四个工具：

| 工具 | 用途 |
| --- | --- |
| `write_file` | 写文本到工作目录，自动建子目录 |
| `read_file` | 读回刚写的/下载的文件（文本，最多 40 万字节/字符）；PDF 自动转文本，`query` 可按关键词返回命中行及上下文 |
| `list_files` | 看工作目录里有什么 |
| `fetch_to_file` | 把附件链接下载成本地文件（二进制也支持；PDF 下载后由 `read_file` 自动转文本） |

四个工具的路径都被钉死在本题工作目录内：`..`、绝对路径逃逸一律拒绝。
产物收集是「工具写过的 + 工作目录里新增的」，最多 100 个、合计 ≤ 11 MiB；
简介优先取写入时的正文，其次读文件头 4 KiB，二进制则给「文件名 + 字节数 + 类型」。

## 自测

不需要真实平台，起一个假的 OpenAI 兼容服务就能把契约跑一遍：

```bash
# 1) 假模型：第一轮让 agent 写文件，第二轮收尾
cat > /tmp/mock-model.mjs <<'EOF'
import http from "node:http";
http.createServer((req, res) => {
  if (req.url.endsWith("/models")) {
    return res.end(JSON.stringify({ data: [{ id: "mock-model-v1" }] }));
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const toolSeen = (JSON.parse(body).messages ?? []).some((m) => m.role === "tool");
    const message = toolSeen
      ? { role: "assistant", content: "42，已写入 answer.txt。" }
      : { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function",
          function: { name: "write_file", arguments: '{"path":"answer.txt","text":"42"}' } }] };
    res.end(JSON.stringify({ choices: [{ index: 0, message }] }));
  });
}).listen(8899, "127.0.0.1");
EOF
node /tmp/mock-model.mjs &

# 2) 空目录里按 Runner 的方式启动（Windows 用 ./lingming.exe，其它平台用 lingming）
mkdir -p /tmp/try && cd /tmp/try
lingming.exe --baseurl "http://127.0.0.1:8899/v1" --key "demo-key" \
  prompt "求 19 与 23 的和，并把结果写入 answer.txt。"; echo "exit=$?"

# 3) 自查：标记成对、JSON 三字段、产物可读、轨迹逐行合法
cat answer.txt && head -3 trace.jsonl
```

仓库里还带了 24 项自动化测试（`npm test` 中的 `tests/bench.test.ts`），
其中两项是**真子进程 + 真 HTTP 服务**的端到端：一项校验完整契约，另一项校验模型不可达时的降级行为。

## 常见失败与排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `output_error`：标记不成对 | 有日志混进 stdout | 只用 `console.error` / stderr；本实现已经把所有进度写到 stderr |
| `output_error`：轨迹某行格式错误 | 写到一半被截断，或出现了空行 | 不要自己拼 JSONL，用 `src/bench/trace.ts`；它按整行写并在超限时停写 |
| `output_error`：文件缺失 / 简介为空 | 产物没真的落盘，或只写了绝对路径 | 用 `write_file` 写进工作目录；简介由收集器自动生成，不要手写空串 |
| 每题都是 `error`，answer 是 `fetch failed` | `--baseurl` 不可达或凭据过期 | `curl <baseurl>/models -H "authorization: Bearer <key>"` 先验 |
| 模型一直调工具不收敛 | 题目开放、轮次给太多 | 降 `LINGMING_BENCH_MAX_TURNS`（默认 10）；提示词已要求「接近上限立刻收敛」 |

## 环境变量（可选）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LINGMING_BENCH_MODEL` | 探测 `/models` | 强制模型名，跳过探测 |
| `LINGMING_BENCH_TIMEOUT_MS` | 165000 | 单题总预算；平台 websearch-bench 限时 180s，必须留出收尾余量 |
| `LINGMING_BENCH_FINALIZE_RESERVE_MS` | 普通题 66000 / 表格题 70000 | 收尾预留时间（实际不超过总预算的 42% / 50%）；收尾阶段单次模型请求超时按剩余总预算动态计算，到预算前 2.5s 截止 |
| `LINGMING_BENCH_MAX_TURNS` | 12 | agent 最大轮次（最后 2 轮进入收尾） |
| `LINGMING_BENCH_MAX_TOOL_CALLS` | 28 | 单题工具调用上限 |
| `LINGMING_BENCH_MAX_SEARCHES` | 普通题 18 / 表格题 24 | 搜索软上限（按查询单位计）；`0` 表示不限 |
| `LINGMING_BENCH_KEEP_TRACE` | 未设置 | 设为 `1` 时把每题最终轨迹额外备份到系统临时目录，便于复盘 |
| `LINGMING_BENCH_ECHO` | 未设置 | 自测开关：`1`/`tool`/`long`/`multi`/`answer` 时不调模型，只交一份最小轨迹，用于验证协议 |
| `LINGMING_BENCH_COMPACT` | 开启 | 设为 `0` 关闭发给模型前的上下文压缩视图（只压缩旧工具结果与超长 assistant 文本，不改轨迹） |
| `LINGMING_DEEPSEEK_TOOLS_KEY` | 未设置 | 可选：配置后启用 DeepSeek 官方 `/v1/tools/search` 与 `/v1/tools/fetch`；不配置则完全不参与，不占用平台模型 key |
| `LINGMING_ENABLE_API_SEARCH` | 关闭 | 设为 `1` 时允许 auto 链在免费 HTML 覆盖不足时串行补救一次 API（Tavily → DeepSeek，Tavily 用 `basic` 且不带 answer）；Firecrawl 不自动加入，只在显式 `provider=firecrawl` 时使用 |
| `LINGMING_API_SEARCH_MODE` | 未设置 | 设为 `primary` 可恢复旧行为（auto 首次就并行调用所有 API 后端，不先跑 HTML） |
| `LINGMING_ENABLE_SO_API_FALLBACK` | 未设置 | 设为 `1` 才允许健康 360 引擎参与“开启 API 搜索后的 HTML 优先”阶段；默认跳过 `m.so.com` 以避开评测代理证书链问题 |
| `LINGMING_BENCH_MAX_TAVILY_EXTRACTS` | 2 | 单题 `web_fetch` 最多消耗几次 Tavily Extract 回退额度；`LINGMING_ENABLE_TAVILY_EXTRACT=0` 可关闭 |
| `LINGMING_BENCH_MAX_DEEPSEEK_FETCHES` | 2 | 单题 `web_fetch` 最多消耗几次 DeepSeek tools fetch 回退；`LINGMING_ENABLE_DEEPSEEK_FETCH=0` 可关闭 |

提交前会做一次通用校验：拒绝把占位式答复当答案；若题目显式要求 Markdown 表格 / JSON / 列表而草稿不合规，或 Markdown 表格存在空单元格、未核实等占位单元格、列数不一致、Top N 行数不足/表头缺列，或答案里的长数字没有工具证据支持，会合并为最多一次模型修正；修正结果若丢失表格、行数减少或占位单元格增加则保留原草稿。收尾阶段优先通过 `submit_answer` 原生工具（`tool_choice:"required"`）提交答案，网关不支持时回退旧的纯文本收尾协议。
