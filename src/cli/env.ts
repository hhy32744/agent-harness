/**
 * `.env` 载入器：让 `npm run lingming` 开箱即用，不必每开一个终端先 export 一次密钥。
 *
 * 为什么需要它：PowerShell 的 `$env:XXX` 只活一个窗口，cmd 的 set 只活一个进程，
 * 而使用者的真实期待是「打开终端 → npm run lingming → 能聊」。
 * 把密钥放进项目根的 `.env`（已在 .gitignore 里），由程序自己读，才符合这个期待。
 *
 * 规则刻意保守，避免出现「我明明 export 了却没用」这类难查问题：
 *   1. 只读文件，从不写、从不打印任何值（doctor 只报条数与文件名）；
 *   2. process.env 里已有的键绝不覆盖 —— 显式 export / 命令行 > .env 文件；
 *   3. 只认单行 `KEY=VALUE`，忽略空行与 `#` 注释，容忍 `export ` 前缀与成对引号。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** 载入结果，供 doctor 展示「到底从哪读到了什么」 */
export interface DotEnvInfo {
  /** 实际读取成功的文件（绝对路径） */
  file?: string;
  /** 从文件里真正生效的键名（不含量值） */
  applied: string[];
  /** 文件存在但所有键都已被环境变量覆盖，或解析后没有任何有效键 */
  skipped: string[];
  /** 解析过程中被忽略的行（键名非法等），只记行号 */
  ignoredLines: number[];
}

let lastInfo: DotEnvInfo = { applied: [], skipped: [], ignoredLines: [] };

/** 最近一次 loadDotEnv 的结果；doctor 用它渲染「配置文件」一项 */
export function getDotEnvInfo(): DotEnvInfo {
  return lastInfo;
}

/** 候选路径：显式指定优先，其次项目根 .env、.env.local */
function candidatePaths(cwd: string, root: string, env: NodeJS.ProcessEnv): string[] {
  const explicit = env.LINGMING_ENV_FILE?.trim();
  const list: string[] = [];
  if (explicit) list.push(resolve(cwd, explicit));
  list.push(join(root, ".env"), join(root, ".env.local"));
  return [...new Set(list)];
}

/**
 * 向上找 package.json 当作项目根，最多爬 5 层。
 * 这样从子目录里跑 `node build/src/cli/entry.js` 也能命中根目录的 .env。
 */
export function findProjectRoot(cwd: string = process.cwd()): string {
  let dir = resolve(cwd);
  for (let i = 0; i < 5; i += 1) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(cwd);
}

/** 去掉成对引号；不处理转义，密钥里不该有引号 */
function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2) {
    const first = v[0];
    const last = v[v.length - 1];
    if ((first === '"' || first === "'") && first === last) return v.slice(1, -1);
  }
  return v;
}

/**
 * 读取 .env 并注入 process.env（不覆盖已有键）。
 * 找不到任何文件时静默返回 —— 没配 .env 只是「少了一种配置方式」，不是错误。
 */
export function loadDotEnv(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): DotEnvInfo {
  const info: DotEnvInfo = { applied: [], skipped: [], ignoredLines: [] };
  const root = findProjectRoot(cwd);

  for (const path of candidatePaths(cwd, root, env)) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue; // 不存在或不可读，换下一个候选
    }

    info.file = path;
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      let line = lines[i].trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("export ")) line = line.slice(7).trim();

      const eq = line.indexOf("=");
      if (eq <= 0) {
        info.ignoredLines.push(i + 1);
        continue;
      }
      const key = line.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        info.ignoredLines.push(i + 1);
        continue;
      }
      const value = unquote(line.slice(eq + 1));
      if (!value) {
        info.ignoredLines.push(i + 1);
        continue;
      }
      if (env[key] !== undefined && env[key] !== "") {
        info.skipped.push(key); // 环境变量优先，文件不覆盖
        continue;
      }
      env[key] = value;
      info.applied.push(key);
    }
    break; // 命中第一个存在的文件即可，不做多文件叠加
  }

  lastInfo = info;
  return info;
}
