/**
 * ruoxi.exe 的 SEA 启动器。
 *
 * 为什么需要它：评测 Runner 是 Go 写的，Windows 下用 os/exec 直接 CreateProcess，
 * 不认 npm 生成的 `ruoxi.cmd`（.cmd 必须由 shell 解释）。所以需要一个真正的 PE 可执行文件。
 *
 * 这里只做一件事：把参数原样转给同目录 build/ 里的入口，再把退出码带回去。
 * 不把业务代码打进 blob，是为了 `npm run build` 之后 exe 立刻生效，不用重新打包。
 */
const { spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { dirname, join } = require("node:path");

const here = dirname(process.execPath);
const candidates = [
  process.env.RUOXI_ENTRY,
  join(here, "build", "src", "cli", "entry.js"),
];

const entry = candidates.find((p) => p && existsSync(p));
if (!entry) {
  process.stderr.write(
    `ruoxi.exe: 找不到入口 build/src/cli/entry.js（查找过：${candidates.filter(Boolean).join("、")}）\n` +
      "请先在项目目录执行 npm run build\n",
  );
  process.exit(2);
}

const result = spawnSync(process.env.RUOXI_NODE || "node", [entry, ...process.argv.slice(2)], {
  stdio: "inherit",
});

if (result.error) {
  process.stderr.write(`ruoxi.exe: 无法启动 node：${result.error.message}\n`);
  process.exit(2);
}

process.exit(result.status === null ? 1 : result.status);
