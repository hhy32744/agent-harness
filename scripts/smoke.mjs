#!/usr/bin/env node
/**
 * 本地冒烟测试：**不消耗平台提交次数**。
 *
 * 为什么要它：v3 起题库随机下发、只给 2 次提交，不能再"改一版提交一次"。
 * 这个脚本用一批**与题库无关的通用问题**跑完整评测链路（提示词 + 工具 + 轨迹 + <hb_result>），
 * 验证的是「能力是否还在」而不是「某道题答得对不对」：
 *
 *   - 进程能正常退出、stdout 只有一个 <hb_result> 块；
 *   - answer 非空、不是错误兜底文案；
 *   - 轨迹 seq 连续、turn 合法、时间戳是 Unix 毫秒（平台会按这些规则校验）；
 *   - 该搜索的题真的调了工具，该直接答的题没白烧工具调用。
 *
 * 用法：
 *   node scripts/smoke.mjs                 # 全部用例
 *   node scripts/smoke.mjs 1 3             # 只跑第 1、3 个
 *   SMOKE_MODEL=qwen4-35b-a3b node scripts/smoke.mjs
 *
 * 默认**不带 --model**，跟平台契约完全一致（`<程序> --baseurl <地址> --key <凭据> prompt "<题>"`），
 * 模型由端点的 /models 自动探测 —— 这样本地验证过的行为就是提交时的行为。
 *
 * 需要的环境变量（默认读 .env 里的 DASHSCOPE_API_KEY）：
 *   DASHSCOPE_API_KEY / DEEPSEEK_API_KEY / SMOKE_KEY、SMOKE_BASEURL、SMOKE_MODEL
 *
 * 想先照老师的要求在 DeepSeek 官方接口跑通，就：
 *   SMOKE_BASEURL=https://api.deepseek.com SMOKE_KEY=sk-xxx node scripts/smoke.mjs
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const ENTRY = process.env.SMOKE_ENTRY ?? join(ROOT, "build/src/cli/entry.js");
const BASEURL = process.env.SMOKE_BASEURL ?? "https://dashscope.aliyuncs.com/compatible-mode/v1";
// 留空 = 不传 --model，走平台同款的端点探测
const MODEL = process.env.SMOKE_MODEL ?? "";
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 180_000);

/**
 * 通用用例：刻意避开题库题材，覆盖 agent 的几类真实行为。
 * `expectTools` 只做弱断言（该不该联网），不绑定具体引擎或结果。
 */
const CASES = [
  {
    name: "直接作答（不该联网）",
    prompt: "只回一个词：把「苹果」翻译成英文。",
    expectTools: false,
  },
  {
    name: "技术事实（常识可直接答，不强制联网）",
    prompt: "Python 标准库里 tomllib 模块是从哪个版本开始有的？只答版本号。",
    expectTools: undefined,
  },
  {
    name: "数值 + 口径",
    prompt: "法国巴黎市区人口大约多少？给一个数字并说明是哪一年的口径。",
    expectTools: undefined,
  },
  {
    name: "信息可能不存在的题（考「给最接近的」而不是留空）",
    prompt: "某不存在的公司「蓝鲸智造」2026 年第二季度营业收入是多少美元？查不到就给最接近的公开信息并说明。",
    expectTools: true,
  },
  {
    name: "写产物文件",
    prompt: "在工作目录写一个 answer.txt，内容是一行字：smoke-ok。然后说明文件路径。",
    expectTools: undefined,
  },
];

function loadDotEnvKey() {
  if (process.env.SMOKE_KEY) return process.env.SMOKE_KEY;
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  if (process.env.DASHSCOPE_API_KEY) return process.env.DASHSCOPE_API_KEY;
  const envPath = join(ROOT, ".env");
  if (!existsSync(envPath)) return "";
  const text = readFileSync(envPath, "utf8");
  for (const name of ["DEEPSEEK_API_KEY", "DASHSCOPE_API_KEY"]) {
    const m = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*?)\\s*$`, "m").exec(text);
    if (m) return m[1].replace(/^(['"])(.*)\1$/, "$2");
  }
  return "";
}

/** 跑一道题，返回结构化结果（不抛错） */
function runCase(item, key) {
  const cwd = mkdtempSync(join(tmpdir(), "lingming-smoke-"));
  const argv = [ENTRY, "--baseurl", BASEURL, "--key", key];
  if (MODEL) argv.push("--model", MODEL);
  argv.push("--max-turns", "6", "--max-tool-calls", "10", "prompt", item.prompt);
  return new Promise((done) => {
    const child = spawn(process.execPath, argv, { cwd, env: process.env, windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.stdout.on("data", (b) => (out += b.toString()));
    child.stderr.on("data", (b) => (err += b.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      const result = inspect({ item, cwd, code, out, err });
      rmSync(cwd, { recursive: true, force: true });
      done(result);
    });
  });
}

/** 校验一次运行：只查平台会查的硬性规则 + 少量行为断言 */
function inspect({ item, cwd, code, out, err }) {
  const problems = [];
  if (code !== 0) problems.push(`退出码 ${code}`);

  const blocks = out.match(/<hb_result>([\s\S]*?)<\/hb_result>/g) ?? [];
  if (blocks.length !== 1) problems.push(`<hb_result> 块数量 ${blocks.length}（应为 1）`);

  let payload;
  if (blocks.length === 1) {
    try {
      payload = JSON.parse(blocks[0].replace(/<\/?hb_result>/g, ""));
    } catch (e) {
      problems.push(`结果块不是合法 JSON：${e.message}`);
    }
  }

  const answer = payload?.answer ?? "";
  if (!answer.trim()) problems.push("answer 为空");
  if (/^任务执行失败/.test(answer)) problems.push("answer 是错误兜底文案");

  // 轨迹：平台按 seq 连续、turn 从 1 开始（系统提示用 0）、time 为 Unix 毫秒 校验
  const tracePath = payload?.trace;
  if (!tracePath || !existsSync(tracePath)) {
    problems.push("轨迹文件不存在");
  } else {
    const lines = readFileSync(tracePath, "utf8").split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) problems.push("轨迹为空");
    let lastSeq = -1;
    lines.forEach((line, i) => {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        problems.push(`轨迹第 ${i + 1} 行不是 JSON`);
        return;
      }
      if (row.seq !== lastSeq + 1) problems.push(`轨迹 seq 不连续（第 ${i + 1} 行 seq=${row.seq}）`);
      lastSeq = row.seq;
      if (typeof row.time !== "number" || row.time < 1e12) problems.push(`轨迹第 ${i + 1} 行 time 不是 Unix 毫秒`);
    });
  }

  // 产物：要求写文件的用例必须真的落地
  if (item.prompt.includes("answer.txt")) {
    const outputs = payload?.outputs ?? [];
    if (!outputs.some((o) => String(o?.path ?? "").includes("answer.txt"))) problems.push("没有提交 answer.txt");
  }

  // 工具调用：从 stderr 的 [bench] 摘要里读，避免依赖具体日志格式之外的约定
  const m = /\[bench\] status=(\S+) turns=(\d+) tools=(\d+)/.exec(err);
  const status = m?.[1] ?? "?";
  const tools = Number(m?.[3] ?? -1);
  if (m && item.expectTools === false && tools > 0) problems.push(`本不该联网，却调了 ${tools} 次工具`);
  if (m && item.expectTools === true && tools === 0) problems.push("该检索的题一次工具都没调");

  const detected = /\[bench\] 端点探测模型 = (\S+)/.exec(err)?.[1];

  return {
    name: item.name,
    ok: problems.length === 0,
    problems,
    status,
    turns: m?.[2] ?? "-",
    tools: tools < 0 ? "-" : tools,
    detected,
    answer: answer.replace(/\s+/g, " ").slice(0, 60),
  };
}

async function main() {
  const key = loadDotEnvKey();
  if (!key) {
    console.error("缺少密钥：请设置 DASHSCOPE_API_KEY / SMOKE_KEY，或在项目根 .env 里配置");
    process.exit(2);
  }
  if (!existsSync(ENTRY)) {
    console.error(`找不到入口 ${ENTRY}，先跑 npm run build`);
    process.exit(2);
  }

  const picked = process.argv.slice(2).map(Number).filter((n) => n > 0);
  const cases = picked.length ? picked.map((n) => CASES[n - 1]).filter(Boolean) : CASES;

  console.log(`本地冒烟：${cases.length} 题`);
  console.log(`端点 ${BASEURL}`);
  console.log(`模型 ${MODEL || "（不传 --model，由端点 /models 探测，与平台一致）"}\n`);
  const results = [];
  for (const item of cases) {
    process.stdout.write(`· ${item.name} … `);
    const r = await runCase(item, key);
    results.push(r);
    console.log(r.ok ? "通过" : "失败");
  }

  const detected = results.find((r) => r.detected)?.detected;
  if (detected) console.log(`\n端点探测到模型：${detected}`);

  console.log("\n用例".padEnd(34) + "状态".padEnd(8) + "轮次  工具  答复开头");
  for (const r of results) {
    console.log(
      r.name.padEnd(30) + (r.ok ? "✓" : "✗").padEnd(8) + `${r.turns}`.padEnd(6) + `${r.tools}`.padEnd(6) + r.answer,
    );
    for (const p of r.problems) console.log(`    - ${p}`);
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
