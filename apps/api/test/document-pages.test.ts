import test from 'node:test';
import assert from 'node:assert/strict';
import { executeIsolatedExtraction } from '../src/application/documents/document-job.service.js';
import { documentPdf } from './helpers/document-pdf.js';

test('PDF de 292 páginas: extracción aislada incremental, ordenada y sin resultado integral', async () => {
  const units:any[] = [];
  const result = await executeIsolatedExtraction({ buffer:documentPdf(292),fileName:'libro.pdf',isPdf:true,isDocx:false,isText:false,streamUnits:true }, {
    onUnit:async (unit:any) => { units.push(unit); },
  });
  assert.equal(result.success,true,result.error);
  assert.equal(result.pageCount,292);
  assert.equal(units.length,292);
  assert.equal(units[291].index,292);
  assert.match(units[291].text,/MARCADOR292/);
  assert.equal(result.text,undefined);
});

test('PDF superior a política: rechazo temprano y ninguna unidad emitida', async () => {
  let count=0;
  const result=await executeIsolatedExtraction({buffer:documentPdf(51),fileName:'51.pdf',isPdf:true,isDocx:false,isText:false,maxPdfPages:50,streamUnits:true}, {onUnit:async()=>{count++;}});
  assert.equal(result.errorCode,'PDF_PAGE_LIMIT_EXCEEDED'); assert.equal(count,0);
});

test('Reanudación desde página confirmada y backpressure', async () => {
  let pending=0,peak=0;const indexes:number[]=[];
  const result=await executeIsolatedExtraction({buffer:documentPdf(10),fileName:'10.pdf',isPdf:true,isDocx:false,isText:false,streamUnits:true,startUnit:8}, {onUnit:async(unit:any)=>{
    pending++;peak=Math.max(peak,pending);await new Promise(r=>setTimeout(r,5));indexes.push(unit.index);pending--;
  }});
  assert.equal(result.success,true,result.error);assert.deepEqual(indexes,[8,9,10]);assert.equal(peak,1);
});

test('Límite predeterminado: 500 completas y 501 rechazadas',async()=>{
  let count=0;
  const ok=await executeIsolatedExtraction({buffer:documentPdf(500),fileName:'500.pdf',isPdf:true,isDocx:false,isText:false,streamUnits:true},{onUnit:async()=>{count++;}});
  assert.equal(ok.success,true,ok.error);assert.equal(count,500);
  const rejected=await executeIsolatedExtraction({buffer:documentPdf(501),fileName:'501.pdf',isPdf:true,isDocx:false,isText:false,streamUnits:true});
  assert.equal(rejected.errorCode,'PDF_PAGE_LIMIT_EXCEEDED');
});

test('Fallo al persistir una página y cancelación no dejan procesos pendientes',async()=>{
  const seen:number[]=[];
  const result=await executeIsolatedExtraction({buffer:documentPdf(10),fileName:'failure.pdf',isPdf:true,isDocx:false,isText:false,streamUnits:true},{onUnit:async(unit:any)=>{if(unit.index===4)throw Object.assign(new Error('fallo simulado de persistencia'),{code:'DOCUMENT_PERSISTENCE_FAILED'});seen.push(unit.index);}});
  assert.equal(result.errorCode,'DOCUMENT_PERSISTENCE_FAILED');assert.deepEqual(seen,[1,2,3]);
  const controller=new AbortController();controller.abort();
  const cancelled=await executeIsolatedExtraction({buffer:documentPdf(1),fileName:'cancel.pdf',isPdf:true,isDocx:false,isText:false},{signal:controller.signal});
  assert.equal(cancelled.errorCode,'DOCUMENT_CANCELLED');
});
