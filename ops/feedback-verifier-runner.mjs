import http from 'node:http';
import path from 'node:path';
import {createRequire} from 'node:module';
import {chmod, lstat, unlink} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const require = createRequire(new URL('../harness/package.json', import.meta.url));
const {newQuickJSWASMModuleFromVariant} = require('quickjs-emscripten-core');
const variant = require('@jitl/quickjs-wasmfile-release-sync').default;
const library = newQuickJSWASMModuleFromVariant(variant);
const byteLimit = 3 * 1024 * 1024;

export async function runModuleCase({modules, file, name, args}) {
  if (!modules || !Object.hasOwn(modules, file) || typeof name !== 'string' || !Array.isArray(args))
    throw Error('无效的模块测试输入');
  const wasm = await library;
  const rt = wasm.newRuntime();
  rt.setMemoryLimit(16 * 1024 * 1024);
  rt.setMaxStackSize(256 * 1024);
  const until = Date.now() + 1200;
  rt.setInterruptHandler(() => Date.now() >= until);
  const ctx = rt.newContext();
  const loaded = new Set();
  function take(result) {
    if (result.error) {
      const err = ctx.dump(result.error);
      result.error.dispose();
      throw Error(typeof err?.message === 'string' ? err.message.slice(0, 350) : '模块执行失败');
    }
    return result.value;
  }
  try {
    rt.setModuleLoader(
      (id) => {
        if (!Object.hasOwn(modules, id) || typeof modules[id] !== 'string')
          throw Error('测试环境无法载入此模块');
        loaded.add(id);
        return modules[id];
      },
      (base, requested) => {
        if (!requested.startsWith('./') && !requested.startsWith('../'))
          throw Error('此测试环境仅支持项目内相对模块');
        return path.posix.normalize(path.posix.join(path.posix.dirname(base), requested.split('?')[0]));
      }
    );
    // No Node objects, sockets or host callbacks are installed in the guest.
    // Only the chosen function and its input enter this VM; comparison runs outside it.
    const run =
      'import * as m from ' +
      JSON.stringify('./' + file) +
      ';\n' +
      'if (typeof m[' +
      JSON.stringify(name) +
      '] !== "function") throw Error("导出函数不存在");\n' +
      'Promise.resolve().then(()=>m[' +
      JSON.stringify(name) +
      '](...' +
      JSON.stringify(args) +
      ')).then(v=>{globalThis.__observed=JSON.stringify({value:v})},e=>{globalThis.__problem=String(e)});';
    take(ctx.evalCode(run, '__case.mjs', {type: 'module'})).dispose();
    while (rt.hasPendingJob()) {
      if (Date.now() >= until) throw Error('模块测试超时');
      const result = rt.executePendingJobs(32);
      if (result.error) take(result);
    }
    function stringValue(key) {
      const handle = ctx.getProp(ctx.global, key);
      try {
        return ctx.typeof(handle) === 'string' ? ctx.getString(handle) : undefined;
      } finally {
        handle.dispose();
      }
    }
    const problem = stringValue('__problem');
    if (problem) return {exception: problem.slice(0, 350), loaded: [...loaded]};
    const result = stringValue('__observed');
    if (!result || result.length > 64000) throw Error('模块没有返回有界 JSON 结果');
    const value = JSON.parse(result);
    if (!Object.hasOwn(value, 'value')) throw Error('模块未返回 JSON 值');
    return {actual: value.value, loaded: [...loaded]};
  } finally {
    ctx.dispose();
    rt.dispose();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await library;
  process.umask(0o077);
  const socket = '/bridge/run.sock';
  const exists = await lstat(socket).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (exists && !exists.isSocket()) throw Error('验证服务套接字路径已被占用');
  if (exists) await unlink(socket);
  const server = http.createServer({requestTimeout: 12000, headersTimeout: 8000}, async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
      res.end(JSON.stringify(value));
    };
    if (req.method !== 'POST' || req.url !== '/run') return send(404, {error: '接口不存在'});
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > byteLimit) return send(413, {error: '测试模块过大'});
        chunks.push(chunk);
      }
      const result = await runModuleCase(JSON.parse(Buffer.concat(chunks)));
      send(200, result);
    } catch (error) {
      send(422, {error: String(error.message).slice(0, 350)});
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  await chmod(socket, 0o600);
  console.log('Feedback verification runner ready');
}
