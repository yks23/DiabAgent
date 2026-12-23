import {randomUUID} from 'node:crypto';
import {lstat, readdir, readFile, realpath, rename, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';

const string = {type:'string'};
const integer = {type:'integer',minimum:0};
const schema = (name, description, properties, required = []) => ({type: 'function', name, description,
  inputSchema: {type: 'object', properties, required, additionalProperties: false}, deferLoading: false});
export const repairTools = [
  schema('repair_list', 'List candidate source paths. Use query to filter a large list.', {query:string}),
  schema('repair_read', 'Read a candidate file. offset is a character offset, nextOffset reads the next page.', {path:string,offset:integer}, ['path']),
  schema('repair_replace', 'Replace exactly one occurrence of before in an existing candidate source. Use to fix the flaw.', {path:string,before:string,after:string}, ['path','before','after']),
  schema('repair_write', 'Create a candidate source file or write the acceptance.json test input. Existing source edits use repair_replace.', {path:string,content:string}, ['path','content']),
  schema('repair_handoff', 'Submit the edited candidate and its acceptance.json for independent baseline/fixed replay. State the behavior changed; validation runs outside your workspace.', {summary:string}, ['summary']),
];
const protectedFiles = new Set(['REPORT.json','REPAIR.md']);
const pathOK = input => typeof input === 'string' && input.length <= 600 && input.split('/').every(s => /^[\p{L}\d_-][\p{L}\d._-]{0,180}$/u.test(s));

export async function repairFileTool(root, name, input) {
  if (!input || typeof input !== 'object') throw Error('Invalid tool input');
  if (await realpath(root) !== root) throw Error('Candidate has moved');
  if (name === 'repair_list') {
    const matches = [], query = (input.query || '').toLowerCase();
    async function visit(dir, prefix) {
      for (const entry of await readdir(dir, {withFileTypes:true})) {
        const rel = prefix + entry.name;
        if (!pathOK(rel) || entry.name === 'node_modules') continue;
        if (entry.isDirectory()) await visit(path.join(dir, entry.name), rel+'/');
        else if (entry.isFile() && rel.toLowerCase().includes(query)) matches.push(rel);
      }
    }
    await visit(root,'');
    return {paths: matches.sort().slice(0,400), total: matches.length};
  }
  const relative = input.path;
  if (!pathOK(relative) || relative.split('/').includes('node_modules')) throw Error('Invalid candidate path');
  const full = path.join(root,relative);
  // Only the trusted workspace provisioner creates directories. Model tools cannot
  // create links or follow a link into the baseline or adjacent cases.
  if (await realpath(path.dirname(full)) !== path.dirname(full)) throw Error('Invalid candidate directory');
  const info = await lstat(full).catch(e => {if(e.code !== 'ENOENT')throw e; return null;});
  if (info && (!info.isFile() || info.size > 1024*1024)) throw Error('Expected a regular candidate text file');
  if (name === 'repair_read') {
    if (!info) throw Error('File not found');
    const source = await readFile(full,'utf8'), offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > source.length) throw Error('Invalid file offset');
    return {text: source.slice(offset,offset+16000), nextOffset: offset+16000<source.length ? offset+16000 : null};
  }
  if (protectedFiles.has(relative)) throw Error('The source case and repair instructions are kept unchanged');
  let contents;
  if (name === 'repair_replace' && info) {
    const {before,after}=input;
    if (typeof before !== 'string' || !before.length || typeof after !== 'string') throw Error('Expected before and after text');
    const original=await readFile(full,'utf8'), first=original.indexOf(before);
    if (first < 0 || original.indexOf(before,first+1)!==-1) throw Error('before must match exactly once');
    contents=original.slice(0,first)+after+original.slice(first+before.length);
  } else if(name === 'repair_write' && (!info || relative==='acceptance.json')) contents=input.content;
  else throw Error('Use repair_replace on existing source files');
  if(typeof contents !== 'string' || Buffer.byteLength(contents)>1024*1024)throw Error('Invalid file contents');
  const temp=full+'.tmp-'+randomUUID();
  try {await writeFile(temp,contents,{mode:0o600,flag:'wx'});await rename(temp,full);}
  finally{await unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
  return {path:relative,bytes:Buffer.byteLength(contents)};
}
