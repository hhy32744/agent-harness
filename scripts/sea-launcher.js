/**
 * lingming.exe 的 SEA 启动器。
 *
 * 为什么需要它：评测 Runner 是 Go 写的，Windows 下用 os/exec 直接 CreateProcess，
 * 不认 npm 生成的 `lingming.cmd`（.cmd 必须由 shell 解释）。所以需要一个真正的 PE 可执行文件。
 *
 * 这里只做一件事：把参数原样转给同目录 build/ 里的入口，再把退出码带回去。
 * 不把业务代码打进 blob，是为了 `npm run build` 之后 exe 立刻生效，不用重新打包。
 */
const { spawnSync } = require("node:child_process");
const { existsSync, appendFileSync } = require("node:fs");
const { dirname, join } = require("node:path");

// 本地复现用：把 harness-bench 传进来的完整 argv（含题目）记到日志。
// 默认关闭 —— 只有显式设 LINGMING_DEBUG_ARGV=1 才写，避免平时把题目落到磁盘上。
if (process.env.LINGMING_DEBUG_ARGV === "1") {
  try {
    appendFileSync(
      join(dirname(process.execPath), "launcher-argv.log"),
      JSON.stringify({ t: new Date().toISOString(), argv: process.argv.slice(1) }) + "\n",
    );
  } catch {}
}

// 最早期环境快照：定位「未验证模型链路」用。runner 拉起 agent 时注入的代理/CA/凭据
// 相关变量，在这里就能拿到——即使 agent 后面根本没走到 runBench 也能看到 runner 到底注入了什么。
// 只在显式 LINGMING_DEBUG_ENV=1 时写，落到系统 TEMP，避免污染题目。
if (process.env.LINGMING_DEBUG_ENV === "1") {
  try {
    const os = require("node:os");
    const path = require("node:path");
    const relevant = Object.keys(process.env)
      .filter((k) => /proxy|ca_cert|node_use|node_extra|harness|bench|model|key|token/i.test(k))
      .map((k) => `${k}=${process.env[k]}`)
      .join("\n");
    const body =
      `=== launcher ${new Date().toISOString()} ===\n` +
      `argv=${JSON.stringify(process.argv.slice(1))}\n` +
      `cwd=${process.cwd()}\n` +
      `execPath=${process.execPath}\n` +
      `node=${process.version}\n` +
      `${relevant || "（无相关环境变量）"}\n\n`;
    appendFileSync(path.join(os.tmpdir(), "lingming-launcher-env.log"), body, "utf8");
  } catch {}
}

const here = dirname(process.execPath);
const candidates = [
  process.env.LINGMING_ENTRY,
  join(here, "build", "src", "cli", "entry.js"),
];

// 关键：确保 exe 同目录的 .env 一定被载入。runner 用 os/exec 拉起 lingming.exe 时，
// cwd 可能是任意临时目录，而 entry 的 loadDotEnv 默认只从 cwd 向上找 package.json，
// 一旦 cwd 不对就找不到 .env（LINGMING_TAVILY_KEY 等凭据会丢失）。
// 这里把 exe 所在目录的 .env 显式指给 entry，让 Tavily key 等配置无条件生效。
const envFileHere = join(here, ".env");
if (!process.env.LINGMING_ENV_FILE && existsSync(envFileHere)) {
  process.env.LINGMING_ENV_FILE = envFileHere;
}

const entry = candidates.find((p) => p && existsSync(p));
if (!entry) {
  process.stderr.write(
    `lingming.exe: 找不到入口 build/src/cli/entry.js（查找过：${candidates.filter(Boolean).join("、")}）\n` +
      "请先在项目目录执行 npm run build\n",
  );
  process.exit(2);
}

const result = spawnSync(process.env.LINGMING_NODE || "node", [entry, ...process.argv.slice(2)], {
  stdio: "inherit",
});

if (result.error) {
  process.stderr.write(`lingming.exe: 无法启动 node：${result.error.message}\n`);
  process.exit(2);
}

process.exit(result.status === null ? 1 : result.status);
