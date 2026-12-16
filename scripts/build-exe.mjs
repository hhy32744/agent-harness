/**
 * 生成 lingming.exe：用 Node 官方的 Single Executable Application 做一层转发壳。
 *
 * 产物 = 当前 node.exe 的副本 + 一个很小的 SEA blob，所以不需要额外下载运行时。
 * 平台 Runner 在 Windows 上只能直接 CreateProcess 一个可执行文件，
 * npm 的 .cmd shim 过不了这一关，这个 exe 就是为了补上这一格。
 *
 * 用法：
 *   node scripts/build-exe.mjs           # 生成 ./lingming.exe
 *   node scripts/build-exe.mjs --clean   # 只删产物
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const exePath = join(root, "lingming.exe");
const blobPath = join(here, "sea-prep.blob");
const configPath = join(here, "sea-config.json");

if (process.argv.includes("--clean")) {
  for (const p of [exePath, blobPath, configPath]) rmSync(p, { force: true });
  process.stdout.write("已清理 lingming.exe / sea-prep.blob / sea-config.json\n");
  process.exit(0);
}

const entry = join(root, "build", "src", "cli", "entry.js");
if (!existsSync(entry)) {
  process.stderr.write("缺少 build/src/cli/entry.js，先执行 npm run build\n");
  process.exit(1);
}

// 1) 生成 SEA 配置并打出 blob
writeFileSync(
  configPath,
  JSON.stringify(
    {
      main: join(here, "sea-launcher.js"),
      output: blobPath,
      disableExperimentalSEAWarning: true,
    },
    null,
    2,
  ),
);
execFileSync(process.execPath, ["--experimental-sea-config", configPath], { stdio: "inherit" });

// 2) 复制当前 node 作为宿主，再把 blob 注入
copyFileSync(process.execPath, exePath);
const FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
// npx.cmd 在 Git Bash 下不能直接 exec（CreateProcess 不解释 .cmd），
// 所以优先用 node + npx-cli.js 调，兜底才交给 shell 找 npx。
const nodeDir = dirname(process.execPath);
const npxCli = [join(nodeDir, "npx-cli.js"), join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js")].find(existsSync);
const postjectArgs = ["--yes", "postject", exePath, "NODE_SEA_BLOB", blobPath, "--sentinel-fuse", FUSE];
if (npxCli) {
  execFileSync(process.execPath, [npxCli, ...postjectArgs], { stdio: "inherit", cwd: root });
} else {
  execFileSync("npx", postjectArgs, { stdio: "inherit", cwd: root });
}

rmSync(blobPath, { force: true });
rmSync(configPath, { force: true });
process.stdout.write(`已生成 ${exePath}\n`);
