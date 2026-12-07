import { createHash } from 'node:crypto';

export const EMBEDDING_PROFILE = 'e5-small-614241f-int8-v1';
export const hashText = (value:string) => createHash('sha256').update(value,'utf8').digest('hex');
export interface EmbeddingWindow { text:string; start:number; end:number; truncated?:boolean; }
export interface EmbeddingPort {
  prepare(text:string,kind:'query'|'passage',signal?:AbortSignal):Promise<EmbeddingWindow[]>;
  embed(texts:string[],kind:'query'|'passage',signal?:AbortSignal):Promise<number[][]>;
}
export function validateVector(vector:unknown):number[] {
  if(!Array.isArray(vector)||vector.length!==384||vector.some(n=>typeof n!=='number'||!Number.isFinite(n)))throw new Error('EMBEDDING_VECTOR_INVALID');
  const norm=Math.sqrt(vector.reduce((n,x)=>n+x*x,0));
  if(Math.abs(norm-1)>0.01)throw new Error('EMBEDDING_NOT_NORMALIZED');
  return vector;
}
export class LocalEmbeddingClient implements EmbeddingPort {
  private async call(path:string,data:any,signal?:AbortSignal){
    const port=Number(process.env.DANIELA_EMBEDDING_PORT||8766);
    const secret=process.env.DANIELA_EMBEDDING_SECRET;
    if(!secret||secret.length<32||!Number.isInteger(port)||port<1024||port>65535)throw new Error('EMBEDDING_NOT_CONFIGURED');
    const response=await fetch(`http://127.0.0.1:${port}/${path}`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${secret}`},
      body:JSON.stringify({profile:EMBEDDING_PROFILE,...data}),signal:signal||AbortSignal.timeout(32000)});
    if(!response.ok)throw new Error(`EMBEDDING_HTTP_${response.status}`);
    const result:any=await response.json();
    if(result.profile!==EMBEDDING_PROFILE)throw new Error('EMBEDDING_PROFILE_MISMATCH');
    return result;
  }
  async prepare(text:string,kind:'query'|'passage',signal?:AbortSignal):Promise<EmbeddingWindow[]>{
    const {windows}=await this.call('prepare',{text,kind},signal);
    if(!Array.isArray(windows)||!windows.length||windows.some(w=>typeof w.text!=='string'||!Number.isInteger(w.start)||!Number.isInteger(w.end)||w.start<0||w.end<=w.start||w.end>text.length))throw new Error('EMBEDDING_WINDOWS_INVALID');
    if(kind==='passage'&&(windows[0].start!==0||windows.at(-1).end!==text.length||windows.some((w,i)=>i>0&&w.start>windows[i-1].end)))throw new Error('EMBEDDING_COVERAGE_INCOMPLETE');
    return windows;
  }
  async embed(texts:string[],kind:'query'|'passage',signal?:AbortSignal){
    const {vectors}=await this.call('embed',{texts,kind},signal);
    if(!Array.isArray(vectors)||vectors.length!==texts.length)throw new Error('EMBEDDING_BATCH_INCOMPLETE');
    return vectors.map(validateVector);
  }
}
