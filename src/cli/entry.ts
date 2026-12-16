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

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.stderr.write(`lingming: 未捕获异常：${describeError(err)}\n`);
    process.exitCode = 1;
  });
