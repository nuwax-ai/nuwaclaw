#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

/**
 * 从指定包的 package.json bin 字段解析本地 CLI 入口。
 *
 * 不在构建脚本里使用 npx：Windows + npm 11.21+ 会通过 cmd.exe 以带引号的
 * 裸命令名调用 pnpm 的 .cmd shim，导致 shim 内的 %~dp0 解析到当前目录，
 * 最终报 MODULE_NOT_FOUND。直接解析绝对路径可绕开整条 shim 调用链。
 */
function resolvePackageBin(packageName, binName, options = {}) {
  const basedir = path.resolve(options.cwd || __dirname);
  const req = createRequire(path.join(basedir, 'package.json'));

  let packageJsonPath;
  try {
    packageJsonPath = req.resolve(`${packageName}/package.json`);
  } catch (error) {
    throw new Error(
      `[local-cli] Cannot resolve package "${packageName}" from ${basedir}: ${error.message}`,
    );
  }

  const pkg = req(packageJsonPath);
  const relativeBin =
    typeof pkg.bin === 'string' ? pkg.bin : pkg.bin && pkg.bin[binName];
  if (typeof relativeBin !== 'string' || relativeBin.length === 0) {
    throw new Error(
      `[local-cli] Package "${packageName}" does not declare bin "${binName}"`,
    );
  }

  const cliPath = path.resolve(path.dirname(packageJsonPath), relativeBin);
  if (!fs.existsSync(cliPath)) {
    throw new Error(
      `[local-cli] Resolved CLI does not exist: ${cliPath} (package "${packageName}", bin "${binName}")`,
    );
  }

  return fs.realpathSync(cliPath);
}

module.exports = { resolvePackageBin };
