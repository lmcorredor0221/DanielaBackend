import test from 'node:test';
import assert from 'node:assert/strict';
import {threshold,assessStep,contrast,academicDecision} from '../dist/application/evaluation/closure-decision.js';
import {defaults,settingsSchema} from '../dist/application/evaluation/mastery.js';
import {classroomCommand,diagnosisChanged} from '../dist/application/evaluation/mastery-recovery.js';

const a={item:'a',criterion:'d',maximum:'50',earned:'14',valid:true};
const b={...a,item:'b',earned:'50'};
const proof=(key,changes={})=>({item:'a',criterion:'d',origin:'class',at:1,key,source:key,outcome:'verified',actor:'teacher',ratio:8600,...changes});
const done=assessStep(a,[proof('1')],1);
test('Una confirmación de autonomía posterior a la publicación actualiza obligaciones sin acreditar el logro',()=>{
 const pending=assessStep(a,[],1);
 assert.equal(diagnosisChanged([],[a]),true);
 assert.equal(diagnosisChanged([pending],[a]),false);
 assert.equal(diagnosisChanged([pending,b],[b,a]),false);
 assert.equal(diagnosisChanged([pending],[{...a,criterion:'otro'}]),true);
 assert.equal(diagnosisChanged([pending],[]),true);
 assert.equal(decision({steps:[pending],trial:null}).state,'pending');
});
const settings={...defaults,recoveryMode:'auto'};
const decision=(opts={},mode='auto')=>academicDecision({settings:{...settings,recoveryMode:mode},precision:2,grade:3.2,steps:[done],trial:4.3,...opts});

test('El mínimo es la primera nota representable, sin rebajar una nota aprobada',()=>{
 assert.equal(threshold(7500,1),3.8);
 assert.equal(threshold(7501,2),3.76);
 assert.deepEqual([3.74,3.75,3.76].map(grade=>decision({grade}).delta),[0.01,0,0]);
 assert.equal(decision().delta,0.55);
 assert.equal(decision({trial:3.75}).state,'ready');
 assert.equal(decision({trial:3.74}).state,'insufficient');
});
test('La autonomía exige evidencia distinta del mismo origen y criterio, con o sin apoyos de acceso',()=>{
 const proofs=[proof('x',{outcome:'assisted',ratio:null}),proof('a'),proof('a'),proof('b',{item:'b'}),proof('c',{criterion:'z'})];
 const partial=assessStep(a,proofs,2);
 assert.equal(partial.verified,1);
 assert.equal(partial.closed,false);
 proofs.push(proof('d',{support:'access',ratio:9000}));
 assert.equal(assessStep(a,proofs,2).ratio,8600);
 for(const outcome of ['unmet','review'])assert.equal(assessStep(a,[...proofs,proof('e',{outcome})],2).closed,false);
});
test('Se puede cerrar en clase sin publicar equivalencia. No se infiere nota del apoyo',()=>{
 const closed=assessStep(a,[proof('c',{ratio:null})],1);
 assert.equal(closed.closed,true);
 assert.equal(decision({steps:[closed]}).state,'check');
 assert.equal(contrast([{id:'a',...a}],[closed],2),null);
 for(const steps of [[],[done,assessStep(b,[],1)],[{...done,valid:false}]]){
  assert.equal(decision({steps}).delta,0);
 }
});
test('La nota de contraste conserva las preguntas sin brecha y redondea una vez',()=>{
 const items=[{id:'a',...a},{id:'b',...b}];
 const other=assessStep(b,[proof('2',{item:'b'})],1);
 assert.equal(contrast(items,[done],2),4.65);
 assert.equal(contrast(items,[other,done],2),4.3);
 assert.equal(contrast(items,[done,other],2),4.3);
 assert.equal(contrast([{id:'a',...a},{id:'b',...b,earned:'0'}],[done],2),2.15);
 assert.equal(contrast([{id:'a',...a}],[other],2),null);
});
test('Sin autorización, vigencia, equivalencia o publicación no procede el abono',()=>{
 for(const mode of ['legacy','off','observe','teacher'])assert.equal(decision({},mode).delta,0);
 assert.equal(decision({},'teacher').state,'proposed');
 assert.equal(decision({approve:true},'teacher').delta,0.55);
 assert.equal(decision({approve:true,obstruction:'Periodo cerrado'},'teacher').delta,0);
 assert.equal(decision({trial:null}).delta,0);
 const {passBps,recoveryDays,recoveryMode,...old}=settings;
 assert.equal(settingsSchema.parse(old).recoveryMode,'legacy');
 assert.equal(settingsSchema.safeParse({...settings,passBps:10001}).success,false);
});
test('El cliente no decide el monto, el actor ni las condiciones del cierre',()=>{
 const cmd={action:'verify',session:'s',version:1,seq:0,item:'i',criterion:'d',request:'r',task:'Caso nuevo',date:'2026-12-18',
  reason:'Explica el proceso.',support:'own',ratio:8000,confirmed:true};
 assert.ok(classroomCommand.safeParse(cmd).success);
 for(const changes of [{score:5},{actor:'otro'},{ratio:10001},{confirmed:false},{criterion:''},{support:'unknown'}])
  assert.equal(classroomCommand.safeParse({...cmd,...changes}).success,false);
});
