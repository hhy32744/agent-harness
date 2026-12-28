#!/usr/bin/env node
/**
 * 可执行入口：package.json 的 bin.lingming 指向编译后的这个文件。
 * 只负责三件事：载入 .env、把进程参数交给 main、保证异常不会变成一段裸栈。
 *
 * .env 必须在这里载入，且要早于任何读 process.env 的模块 ——
 * 否则 resolveConfig 拿到的是空密钥，用户会看到「缺少模型密钥」而不知道 .env 明明存在。
 */
import { main } from "./index";
import { loadDotEnv } from "./env";
import { describeError } from "../types";

loadDotEnv();

const benchPrompt = process.argv[2] === "prompt" && process.argv.includes("--baseurl") && process.argv.includes("--key");

function finish(code: number): void {
  if (!benchPrompt) {
    process.exitCode = code;
    return;
  }
  // 评测通道输出完结果块后必须立即退出：代理/keep-alive 连接可能让 Node 事件循环
  // 多存活十几秒，Runner 等到 180s 会直接杀进程并报 409（本题 Token 用量异常或尚未结算）。
  // 先写入一个空块，它的回调在之前的结果块全部刷出后触发，再强制退出。
  try {
    process.stdout.write("", () => process.exit(code));
  } catch {
    process.exit(code);
  }
}

main(process.argv.slice(2))
  .then(finish)
  .catch((err: unknown) => {
    process.stderr.write(`lingming: 未捕获异常：${describeError(err)}\n`);
    finish(1);
  });
