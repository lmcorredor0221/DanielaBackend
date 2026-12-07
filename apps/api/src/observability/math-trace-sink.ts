import { mkdir, readdir, readFile, rename, rm, stat, appendFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { MathVerificationTrace } from '../application/math-verification.service.js';
import { securePrivateMathTraceDirectory } from './private-trace-acl.js';

const DEFAULT_MAX_FILE_BYTES=10*1024*1024;
const DEFAULT_MAX_FILES=10;
const DEFAULT_RETENTION_MS=7*24*60*60*1000;
const queues=new Map<string,Promise<unknown>>();
const REVIEW_FILE_PREFIX='math-trace-reviews';

export interface MathTraceFileSinkOptions {
  directory?:string;
  maxFileBytes?:number;
  maxFiles?:number;
  retentionMs?:number;
  now?:number;
  replayInput?:unknown;
}

export interface PrivateMathTraceSummary {
  traceId:string;tenantId:string;sessionId:string;itemId:string;workshopId:string;versionNumber:number;attemptNumber:number;
  terminalStatus:'ERROR';createdAt:string;durationMs:number;eventCount:number;truncated:boolean;
}

export type MathTraceTechnicalReviewStatus='REVIEWED'|'CLOSED';
export interface MathTraceTechnicalReview {
  traceId:string;tenantId:string;sessionId:string;status:MathTraceTechnicalReviewStatus;
  reviewerId:string;note:string|null;updatedAt:string;
}

function traceDirectory(options:MathTraceFileSinkOptions) {
  const localState=process.platform==='win32'&&process.env.LOCALAPPDATA
    ?path.join(process.env.LOCALAPPDATA,'Daniela','math-traces')
    :process.env.XDG_STATE_HOME?path.join(process.env.XDG_STATE_HOME,'daniela','math-traces')
      :path.join(os.homedir(),'.local','state','daniela','math-traces');
  const selected=options.directory||process.env.MATH_TRACE_DIR||localState;
  const directory=path.resolve(selected);
  const parts=directory.split(path.sep).filter(Boolean).map(part=>part.toLocaleLowerCase());
  if(parts.some(part=>['public','static','dist'].includes(part)))
    throw new Error('MATH_TRACE_DIRECTORY_MUST_NOT_BE_PUBLIC');
  return directory;
}

function fileAt(directory:string,index:number) { return path.join(directory,`math-traces.${index}.jsonl`); }
function isMissing(error:unknown) { return Boolean(error&&typeof error==='object'&&'code' in error&&(error as NodeJS.ErrnoException).code==='ENOENT'); }

function reviewFileAt(directory:string,index:number) { return path.join(directory,'math-trace-reviews.'+index+'.jsonl'); }

async function prune(directory:string,retentionMs:number,now:number) {
  let names:string[];
  try { names=await readdir(directory); }
  catch(error) { if(isMissing(error)) return; throw error; }
  for(const name of names) {
    if(!/^math-(?:traces|trace-reviews)\.\d+\.jsonl$/.test(name)) continue;
    const file=path.join(directory,name);
    try {
      const fileStat=await stat(file);
      if(now-fileStat.mtimeMs<=retentionMs) {
        const lines=(await readFile(file,'utf8')).split(/\r?\n/).filter(Boolean),kept:string[]=[];
        for(const line of lines) {
          let recordedAt=Number.NaN;
          try {
            const row=JSON.parse(line);
            const timestamp=name.startsWith('math-traces.')
              ?row.trace?.createdAt||row.createdAt
              :row.updatedAt;
            recordedAt=Date.parse(timestamp||'');
          } catch { /* Keep malformed rows until the containing file itself expires. */ }
          if(!Number.isFinite(recordedAt)||now-recordedAt<=retentionMs) kept.push(line);
        }
        if(kept.length===lines.length) continue;
        if(!kept.length) await rm(file,{force:true});
        else {
          const temporary=file+'.'+randomUUID()+'.prune';
          await writeFile(temporary,kept.join('\n')+'\n',{mode:0o600});
          await rename(temporary,file);
        }
      } else await rm(file,{force:true});
    }
    catch(error) { if(!isMissing(error)) throw error; }
  }
}

async function harden(directory:string) { await securePrivateMathTraceDirectory(directory); }

async function existingDirectory(directory:string) {
  try { await stat(directory); await harden(directory); return true; }
  catch(error) { if(isMissing(error)) return false; throw error; }
}

async function readReviewRows(directory:string) {
  let names:string[];
  try { names=await readdir(directory); }
  catch(error) { if(isMissing(error)) return [] as string[]; throw error; }
  const files=names.filter(name=>/^math-trace-reviews\.\d+\.jsonl$/.test(name)).sort((a,b)=>
    Number(a.match(/\.(\d+)\.jsonl$/)?.[1])-Number(b.match(/\.(\d+)\.jsonl$/)?.[1]));
  const rows:string[]=[];
  for(const name of files) rows.push(...(await readFile(path.join(directory,name),'utf8')).split(/\r?\n/).filter(Boolean));
  return rows;
}

async function latestReview(directory:string,traceId:string):Promise<MathTraceTechnicalReview|undefined> {
  const rows=await readReviewRows(directory);
  for(let index=rows.length-1;index>=0;index--) {
    const row=JSON.parse(rows[index]) as MathTraceTechnicalReview;
    if(row.traceId===traceId) return row;
  }
  return undefined;
}

async function withDirectoryQueue<T>(directory:string,action:()=>Promise<T>):Promise<T> {
  const previous=queues.get(directory)||Promise.resolve();
  const current=previous.catch(()=>undefined).then(action);
  queues.set(directory,current);
  try { return await current; }
  finally { if(queues.get(directory)===current) queues.delete(directory); }
}

async function rotate(directory:string,maxFiles:number) {
  await rm(fileAt(directory,maxFiles-1),{force:true});
  for(let index=maxFiles-2;index>=0;index--) {
    try { await rename(fileAt(directory,index),fileAt(directory,index+1)); }
    catch(error) { if(!isMissing(error)) throw error; }
  }
}

async function rotateReviews(directory:string,maxFiles:number) {
  await rm(reviewFileAt(directory,maxFiles-1),{force:true});
  for(let index=maxFiles-2;index>=0;index--) {
    try { await rename(reviewFileAt(directory,index),reviewFileAt(directory,index+1)); }
    catch(error) { if(!isMissing(error)) throw error; }
  }
}

async function persist(trace:MathVerificationTrace,options:MathTraceFileSinkOptions,directory:string) {
  if(trace.terminalStatus!=='ERROR') throw new Error('MATH_TRACE_SINK_ACCEPTS_ERROR_TRACES_ONLY');
  if(options.replayInput===undefined) throw new Error('MATH_TRACE_REPLAY_INPUT_REQUIRED');
  const maxFileBytes=options.maxFileBytes??DEFAULT_MAX_FILE_BYTES;
  const maxFiles=Math.max(1,Math.min(DEFAULT_MAX_FILES,Math.floor(options.maxFiles??DEFAULT_MAX_FILES)));
  const retentionMs=options.retentionMs??DEFAULT_RETENTION_MS;
  const now=options.now??Date.now();
  const payload=Buffer.from(`${JSON.stringify({schemaVersion:1,trace,replayInput:options.replayInput})}\n`,'utf8');
  if(!Number.isSafeInteger(maxFileBytes)||maxFileBytes<1||payload.length>maxFileBytes)
    throw new Error('MATH_TRACE_EXCEEDS_PRIVATE_FILE_LIMIT');
  await mkdir(directory,{recursive:true,mode:0o700});
  await harden(directory);
  await prune(directory,retentionMs,now);
  const active=fileAt(directory,0);
  let size=0;
  try { size=(await stat(active)).size; }
  catch(error) { if(!isMissing(error)) throw error; }
  if(size+payload.length>maxFileBytes) await rotate(directory,maxFiles);
  await appendFile(fileAt(directory,0),payload,{flag:'a',mode:0o600});
}

/** Persist an error trace outside the academic transaction in a bounded, ignored local directory. */
export async function writePrivateMathTrace(trace:MathVerificationTrace,options:MathTraceFileSinkOptions={}) {
  const directory=traceDirectory(options);
  await withDirectoryQueue(directory,()=>persist(trace,options,directory));
}

/** Append a technical review/closure without changing any academic record or grade. */
export async function writePrivateMathTraceReview(input:Omit<MathTraceTechnicalReview,'updatedAt'>,options:MathTraceFileSinkOptions={}):Promise<MathTraceTechnicalReview> {
  if(!/^mathtrace_[a-f0-9]{32}$/i.test(input.traceId)) throw new Error('MATH_TRACE_ID_INVALID');
  if(!input.tenantId||!input.sessionId||!input.reviewerId) throw new Error('MATH_TRACE_REVIEW_BINDING_REQUIRED');
  const note=String(input.note||'').trim();
  if(note.length>500) throw new Error('MATH_TRACE_REVIEW_NOTE_TOO_LONG');
  const directory=traceDirectory(options);
  let result!:MathTraceTechnicalReview;
  await withDirectoryQueue(directory,async()=>{
    const maxFileBytes=options.maxFileBytes??DEFAULT_MAX_FILE_BYTES;
    const maxFiles=Math.max(1,Math.min(DEFAULT_MAX_FILES,Math.floor(options.maxFiles??DEFAULT_MAX_FILES)));
    const retentionMs=options.retentionMs??DEFAULT_RETENTION_MS,now=options.now??Date.now();
    await mkdir(directory,{recursive:true,mode:0o700});
    await harden(directory);
    await prune(directory,retentionMs,now);
    const prior=await latestReview(directory,input.traceId);
    if(prior?.status==='CLOSED'&&input.status!=='CLOSED') throw new Error('MATH_TRACE_REVIEW_ALREADY_CLOSED');
    if(prior?.status==='REVIEWED'&&input.status==='REVIEWED') { result=prior; return; }
    if(prior?.status==='CLOSED'&&input.status==='CLOSED') { result=prior; return; }
    if(!prior&&input.status==='CLOSED') throw new Error('MATH_TRACE_REVIEW_MUST_BE_REVIEWED_FIRST');
    result={...input,note:note||null,updatedAt:new Date(now).toISOString()};
    const payload=Buffer.from(JSON.stringify(result)+'\n','utf8');
    if(!Number.isSafeInteger(maxFileBytes)||maxFileBytes<1||payload.length>maxFileBytes)
      throw new Error('MATH_TRACE_REVIEW_EXCEEDS_PRIVATE_FILE_LIMIT');
    const active=reviewFileAt(directory,0);
    let size=0;
    try { size=(await stat(active)).size; }
    catch(error) { if(!isMissing(error)) throw error; }
    if(size+payload.length>maxFileBytes) await rotateReviews(directory,maxFiles);
    await appendFile(reviewFileAt(directory,0),payload,{flag:'a',mode:0o600});
  });
  return result;
}

export async function readPrivateMathTraceReview(traceId:string,options:MathTraceFileSinkOptions={}):Promise<MathTraceTechnicalReview|undefined> {
  if(!/^mathtrace_[a-f0-9]{32}$/i.test(traceId)) return undefined;
  const directory=traceDirectory(options),retentionMs=options.retentionMs??DEFAULT_RETENTION_MS,now=options.now??Date.now();
  return withDirectoryQueue(directory,async()=>{
    if(await existingDirectory(directory)) await prune(directory,retentionMs,now);
    return latestReview(directory,traceId);
  });
}

/** Read one retained error package for local replay/support; this is not an HTTP surface. */
export async function readPrivateMathTracePackage(traceId:string,options:MathTraceFileSinkOptions={}) {
  const directory=traceDirectory(options);
  const retentionMs=options.retentionMs??DEFAULT_RETENTION_MS,now=options.now??Date.now();
  return withDirectoryQueue(directory,async()=>{
    if(await existingDirectory(directory)) await prune(directory,retentionMs,now);
    let names:string[];
    try { names=await readdir(directory); }
    catch(error) { if(isMissing(error)) return undefined; throw error; }
    const files=names.filter(name=>/^math-traces\.\d+\.jsonl$/.test(name)).sort((a,b)=>
      Number(a.match(/\.(\d+)\.jsonl$/)?.[1])-Number(b.match(/\.(\d+)\.jsonl$/)?.[1]));
    for(const name of files) {
      const rows=(await readFile(path.join(directory,name),'utf8')).split(/\r?\n/).filter(Boolean);
      for(let index=rows.length-1;index>=0;index--) {
        const parsed=JSON.parse(rows[index]);
        const trace=(parsed.trace||parsed) as MathVerificationTrace;
        if(trace.traceId===traceId) return parsed.trace?parsed:{schemaVersion:1,trace,replayInput:undefined};
      }
    }
    return undefined;
  });
}

/** List only routing metadata for retained errors; never returns replay inputs or event payloads. */
export async function listPrivateMathTraceSummaries(tenantId:string,options:MathTraceFileSinkOptions={}) {
  if(!tenantId) throw new Error('MATH_TRACE_TENANT_REQUIRED');
  const directory=traceDirectory(options);
  const retentionMs=options.retentionMs??DEFAULT_RETENTION_MS,now=options.now??Date.now();
  return withDirectoryQueue(directory,async()=>{
    if(await existingDirectory(directory)) await prune(directory,retentionMs,now);
    let names:string[];
    try { names=await readdir(directory); }
    catch(error) { if(isMissing(error)) return [] as PrivateMathTraceSummary[]; throw error; }
    const files=names.filter(name=>/^math-traces\.\d+\.jsonl$/.test(name)).sort((a,b)=>
      Number(a.match(/\.(\d+)\.jsonl$/)?.[1])-Number(b.match(/\.(\d+)\.jsonl$/)?.[1]));
    const summaries:PrivateMathTraceSummary[]=[];
    for(const name of files) {
      const rows=(await readFile(path.join(directory,name),'utf8')).split(/\r?\n/).filter(Boolean);
      for(const row of rows) {
      const parsed=JSON.parse(row),trace=parsed.trace||parsed;
      if(trace.terminalStatus!=='ERROR'||trace.binding?.tenantId!==tenantId) continue;
      summaries.push({traceId:trace.traceId,tenantId:trace.binding.tenantId,sessionId:trace.binding.sessionId,itemId:trace.binding.itemId,
        workshopId:trace.binding.workshopId,versionNumber:trace.binding.versionNumber,attemptNumber:trace.binding.attemptNumber,
        terminalStatus:trace.terminalStatus,createdAt:trace.createdAt,durationMs:trace.durationMs,eventCount:trace.events?.length||0,
        truncated:Boolean(trace.truncated)});
      }
    }
    return summaries.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||a.traceId.localeCompare(b.traceId));
  });
}

export async function readPrivateMathTrace(traceId:string,options:MathTraceFileSinkOptions={}) {
  return (await readPrivateMathTracePackage(traceId,options))?.trace as MathVerificationTrace|undefined;
}
