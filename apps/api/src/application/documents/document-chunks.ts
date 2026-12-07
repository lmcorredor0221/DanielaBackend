import { chunkText as legacyChunkText } from '@plataforma/agents';
/** Exhaustive bounded chunks. No token/preview limit may silently truncate an index. */
export function* exhaustiveChunks(text:string,size=2000):Generator<string>{
  let start=0;
  while(start<text.length){
    let end=Math.min(start+size,text.length);
    if(end<text.length){
      const boundary=Math.max(text.lastIndexOf('\n',end),text.lastIndexOf(' ',end));
      if(boundary>start+size/2)end=boundary+1;
      if(end>start&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;
    }
    yield text.slice(start,end);start=end;
  }
}

/** A bounded overlap retains the context of a sentence spanning two pages.
 * Coverage counts only new characters; the overlap is never counted twice. */
export function* contextualPageChunks(text:string,page:number|null,previous?:{text:string;page:number|null}){
  let first=true;
  for(const body of exhaustiveChunks(text,1800)){
    let prefix=first?(previous?.text.slice(-199)||''):'';
    if(/^[\uDC00-\uDFFF]/.test(prefix))prefix=prefix.slice(1);
    yield {content:prefix?prefix+'\n'+body:body,coveredCharacters:body.length,
      pageStart:prefix?previous!.page:page,pageEnd:page};
    first=false;
  }
}

export function exhaustiveDocumentChunks(text:string,sourceTitle:string,opts:{maxChars?:number;maxChunks?:number;sourceId?:string;idPrefix?:string}={}){
  // Preserve the historical normalisation/chunk IDs for course-v1 sources.
  // Enumerate all candidates before applying admission; never accept a truncated prefix.
  const result=legacyChunkText(text,sourceTitle,{...opts,maxChunks:Number.MAX_SAFE_INTEGER});
  if(result.length>(opts.maxChunks||10000))throw Object.assign(new Error('El documento supera el límite de fragmentos. No se guardó un índice incompleto.'),{status:422,code:'DOCUMENT_CHUNK_LIMIT'});
  return result;
}
