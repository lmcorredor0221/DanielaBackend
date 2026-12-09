import test from 'node:test';
import assert from 'node:assert/strict';
import { TutorTurnAdmission, TutorTurnCapacityError } from '../dist/application/tutor-turn-admission.js';

test('admite hasta 8 turnos simultáneos y drena una cola FIFO bajo una ráfaga de 33 solicitudes',async()=>{
  const admission=new TutorTurnAdmission(8,40,5_000);
  let active=0,peak=0;
  const requests=Array.from({length:33},(_,index)=>admission.run(async()=>{
    active++;peak=Math.max(peak,active);
    await new Promise(resolve=>setTimeout(resolve,15));
    active--;return index;
  }));
  assert.deepEqual(admission.snapshot(),{active:8,queued:25});
  const completed=await Promise.all(requests);
  assert.equal(completed.length,33);
  assert.equal(new Set(completed).size,33);
  assert.equal(peak,8);
  assert.deepEqual(admission.snapshot(),{active:0,queued:0});
});

test('rechaza rápido cuando se excede la capacidad de espera',async()=>{
  const admission=new TutorTurnAdmission(1,1,5_000);
  let release;
  const blocker=admission.run(()=>new Promise(resolve=>{release=resolve;}));
  await Promise.resolve();
  const queued=admission.run(async()=>{});
  await assert.rejects(admission.run(async()=>{}),error=>error instanceof TutorTurnCapacityError&&error.code==='AI_CAPACITY_BUSY');
  release();
  await Promise.all([blocker,queued]);
});
