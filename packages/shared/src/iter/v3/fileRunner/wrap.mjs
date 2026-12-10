// file: runner 的 TS 包装(由 tsx 启动):载入 argv[2] 指向的文件,调它的 run(inputs, config),结果写一行带标记的 JSON。
// runner 自己打印的内容照常走 stdout / stderr,宿主只认带标记的那一行。
import { pathToFileURL } from 'node:url';
const MARK = '__EVO_RUNNER_RESULT__';
let input = '';
process.stdin.setEncoding('utf8');
for await (const c of process.stdin) input += c;
try {
  const { inputs, config } = JSON.parse(input || '{}');
  const m = await import(pathToFileURL(process.argv[2]).href);
  const f = typeof m.run === 'function' ? m.run : typeof m.default === 'function' ? m.default : m.default?.run;
  if (typeof f !== 'function') throw new Error('runner file does not export run(inputs, config)');
  const out = await f(inputs ?? {}, config ?? {});
  process.stdout.write('\n' + MARK + JSON.stringify({ ok: true, result: out ?? {} }) + '\n');
} catch (e) {
  process.stdout.write('\n' + MARK + JSON.stringify({ ok: false, error: String(e?.stack ?? e).slice(0, 2000) }) + '\n');
}
