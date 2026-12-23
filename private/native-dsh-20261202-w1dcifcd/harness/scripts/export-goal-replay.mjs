import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {findGoalSessionLog} from '../src/goal-sessions.mjs';
import {buildReplay} from '../replay/replay-data.mjs';

const args = process.argv.slice(2);
const [outputFile, ...reportFiles] = args.length === 2 && args[0].endsWith('.json') ? [...args].reverse() : args;
if (!outputFile?.endsWith('.html') || reportFiles.some(file => !file.endsWith('.json'))) {
  console.error('Usage: node harness/scripts/export-goal-replay.mjs REPLAY.html [REPORT.json ...]');
  process.exit(1);
}

const readOptional = async file => file ? readFile(file, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return '';
}) : '';

async function readReplay(file) {
  const report = JSON.parse(await readFile(file, 'utf8'));
  const directory = path.dirname(path.resolve(file));
  const ids = new Set([report.sessionId, ...(report.trace ?? report.rounds ?? []).map(row => row.sessionId)].filter(Boolean));
  const homes = [path.join(directory, 'state', 'dsh'), path.join(directory, 'dsh'), report.stateDir && path.join(report.stateDir, 'dsh'), report.dshDirectory].filter(Boolean);
  const sessions = [];
  for (const id of ids) {
    for (const home of homes) {
      const log = await readOptional(await findGoalSessionLog(home, id));
      if (log) {
        sessions.push(log);
        break;
      }
    }
  }
  if (!sessions.length && report.sessionLog) {
    const log = await readOptional(report.sessionLog);
    if (log) sessions.push(log);
  }
  const [io, runtime] = await Promise.all([
    readOptional(path.join(directory, 'io.jsonl')),
    readOptional(path.join(directory, 'runtime.log')),
  ]);
  return buildReplay(report, {sessions, io, runtime});
}

const assets = name => readFile(new URL('../replay/' + name, import.meta.url), 'utf8');
const [html, css, js, dataModule, replays] = await Promise.all([
  assets('index.html'), assets('replay.css'), assets('replay.js'), assets('replay-data.mjs'),
  Promise.all(reportFiles.map(readReplay)),
]);
const script = dataModule.replace(/^export /gm, '') + '\n' + js;
const payload = JSON.stringify(replays).replaceAll('<', '\\u003c');
await mkdir(path.dirname(path.resolve(outputFile)), {recursive: true});
await writeFile(outputFile, html.replace('/* replay.css */', () => css)
  .replace('/* replay.js */', () => script).replace('/* replay-data */', () => payload), {mode: 0o600});
console.log(path.resolve(outputFile));
