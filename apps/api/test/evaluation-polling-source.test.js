import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const App={q:{},reg(){},act(){}};
vm.runInNewContext(readFileSync(new URL('../../../mockup/js/views/estudiante/session.js',import.meta.url),'utf8'),{App,U:{esc:String},window:{addEventListener(){}},setTimeout,clearTimeout});
function harness(statuses=['PENDING']){
 let active=true,calls=0,nextId=0;const timers=new Map(),results=[],errors=[];
 const controller=App.createEvaluationPoll({load:async()=>{calls++;return {status:statuses.shift()||'PENDING'}},isActive:()=>active,
  onResult:result=>results.push(result),onError:error=>errors.push(error),schedule:callback=>{const id=++nextId;timers.set(id,callback);return id},cancelTimer:id=>timers.delete(id)});
 return {controller,timers,results,errors,get calls(){return calls},leave(){active=false},async tick(){const [id,callback]=timers.entries().next().value||[];if(callback){timers.delete(id);await callback()}}};
}
test('automatic pending polling stops at five and repeated render starts do not reset its budget',async()=>{
 const h=harness();await h.controller.start();for(let i=0;i<8;i++){await h.controller.start();await h.tick()}
 assert.equal(h.calls,5);assert.equal(h.controller.attempts,5);assert.equal(h.timers.size,0);
});
test('review, published and technical terminal states stop polling immediately',async()=>{
 for(const status of ['PENDING_REVIEW','PUBLISHED','FAILED_TECHNICAL']){
  const h=harness(['PENDING',status]);await h.controller.start();await h.tick();await h.tick();
  assert.equal(h.calls,2);assert.equal(h.results.at(-1).status,status);assert.equal(h.timers.size,0);
 }
});
test('leaving the route or changing owner cancels the next query; explicit cancellation clears the timer',async()=>{
 const h=harness();await h.controller.start();h.leave();await h.tick();assert.equal(h.calls,1);assert.equal(h.timers.size,0);
 const second=harness();await second.controller.start();second.controller.stop();assert.equal(second.timers.size,0);await second.controller.start();assert.equal(second.calls,1);
});
test('a response arriving after cancellation never updates another session; errors stop without retry',async()=>{
 let resolve,calls=0,applied=0,errors=0;
 const controller=App.createEvaluationPoll({load:()=>{calls++;return new Promise(done=>resolve=done)},isActive:()=>true,onResult:()=>applied++,onError:()=>errors++});
 const running=controller.start();controller.stop();resolve({status:'PUBLISHED'});await running;assert.equal(calls,1);assert.equal(applied,0);
 const failed=App.createEvaluationPoll({load:async()=>{throw new Error('controlled')},isActive:()=>true,onResult:()=>applied++,onError:()=>errors++});
 await failed.start();await failed.start();assert.equal(errors,1);assert.equal(failed.attempts,1);
});
