import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DeepSeekProviderAdapter } from '../src/gateway/real-providers.ts';

test('DeepSeek preserves timeout classification after headers while reading the response body', async () => {
 const controller=new AbortController();let sentHeaders=false;
 const server=http.createServer((_req,res)=>{
  res.writeHead(200,{'Content-Type':'application/json'});res.write(' ');sentHeaders=true;
  const timer=setTimeout(()=>controller.abort(new DOMException('Fixture deadline','TimeoutError')),100);
  res.on('close',()=>clearTimeout(timer));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const address=server.address() as {port:number};
  const adapter=new DeepSeekProviderAdapter('local-fixture-key','deepseek-flash',`http://127.0.0.1:${address.port}`);
  await assert.rejects(adapter.complete({systemPrompt:'s',userPrompt:'u',maxTokens:20,signal:controller.signal}),
   (error:any)=>error.code==='TIMEOUT');
  assert.equal(sentHeaders,true);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
});

test('DeepSeek still classifies malformed completed JSON as BAD_RESPONSE',async()=>{
 const server=http.createServer((_req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end('{invalid');});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const adapter=new DeepSeekProviderAdapter('local-fixture-key','deepseek-flash',`http://127.0.0.1:${(server.address() as {port:number}).port}`);
  await assert.rejects(adapter.complete({systemPrompt:'s',userPrompt:'u',maxTokens:20}),(error:any)=>error.code==='BAD_RESPONSE');
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
});
