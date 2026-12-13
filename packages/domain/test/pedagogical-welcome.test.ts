import test from 'node:test';
import assert from 'node:assert/strict';
import { initialPedagogicalWelcomeLog, pedagogicalWelcomeFacts, pedagogicalWelcomeSourceHash, pedagogicalWelcomeText } from '../dist/pedagogy/pedagogical-welcome.js';

const questionHelp={schemaVersion:2,scoringPolicy:'QUESTION_HELP_V1',evalMode:'Automática',objective:'Comparar dos alternativas con datos',maxHints:3,
 responsePolicy:{version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,afterHelpLimit:'REVIEW_AND_CONTINUE',evidenceMode:'CUMULATIVE'},
 phases:[{name:'Comparar',learningGoal:'Contrastar opciones',items:[{id:'q1',question:'Compara las opciones',maxPoints:4},{id:'q2',question:'Justifica la elección',maxPoints:6,responsePolicyOverride:{maxAttemptsPerItem:5}}]}]};
const policy={scaleMax:5,decimals:2,rounding:'HALF_UP',helpFactorsBps:[10000,8000,6000,4000],allowAutomaticEvaluation:true,allowAutomaticPublication:false,minConfidence:80};

test('welcome reports exact configured points and per-question response variation',()=>{
 const facts=pedagogicalWelcomeFacts('Comparación',questionHelp,policy);
 assert.equal(facts.totalPoints,10);
 assert.equal(facts.scaleMax,5);
 assert.match(facts.attemptText,/entre 5 y 8/);
 assert.equal(facts.helpLimit,3);
 assert.equal(facts.publicRules.totalPoints,10);
 assert.match(facts.factText,/10 puntos/);
});

test('legacy rubric welcome never invents question points or a grading scale',()=>{
 const legacy={evalMode:'Manual',objective:'Describir un proceso',phases:[{items:[{question:'Describe'}]}]};
 const facts=pedagogicalWelcomeFacts('Proceso',legacy,null);
 assert.equal(facts.totalPoints,null);
 assert.equal(facts.scaleMax,null);
 assert.equal(facts.publicRules.totalPoints,null);
 assert.doesNotMatch(facts.factText,/10 puntos|escala de 0 a 5/);
 const text=pedagogicalWelcomeText('Explorar el proceso puede ayudarte a formular mejores preguntas.',facts);
 assert.match(text,/El propósito es Describir un proceso/);
 assert.equal(text.split('\n\n').length,2);
});

test('welcome source hash invalidates on learning purpose or evaluation policy changes',()=>{
 const original=pedagogicalWelcomeSourceHash('Comparación',questionHelp,policy);
 assert.notEqual(pedagogicalWelcomeSourceHash('Comparación',questionHelp,{...policy,minConfidence:85}),original);
 assert.notEqual(pedagogicalWelcomeSourceHash('Comparación',{...questionHelp,objective:'Diseñar una tercera opción'},policy),original);
 assert.notEqual(pedagogicalWelcomeSourceHash('Comparación',{...questionHelp,responsePolicy:{...questionHelp.responsePolicy,maxAttemptsPerItem:10}},policy),original);
});

test('a Spanish welcome stored before language selection keeps its original hash and text',()=>{
 // Frozen with the v1 algorithm from the previous main for the questionHelp fixture above.
 const welcome={schemaVersion:1,sourceHash:'0dff956accb8125c9ff41fd7f23ce5e36643e6956b0fd5e915a36db0a5294c77',text:'Bienvenida histórica.'};
 const config={...questionHelp,assessmentPolicySnapshot:{policy},pedagogicalWelcome:welcome};
 const log=initialPedagogicalWelcomeLog(config,'Comparación',1000);
 assert.equal(log[1].welcomeVersion,1);
 assert.equal(log[1].text,welcome.text);
 assert.equal(initialPedagogicalWelcomeLog(config,'Otro título',1000).length,1);
});

test('only a new chat log contains one welcome followed by the active conversation, without scoring events',()=>{
 const facts=pedagogicalWelcomeFacts('Comparación',questionHelp,policy),text=pedagogicalWelcomeText('Explorar alternativas permite sustentar mejor una decisión.',facts);
 const config={...questionHelp,assessmentPolicySnapshot:{policy},pedagogicalWelcome:{schemaVersion:2,sourceHash:pedagogicalWelcomeSourceHash('Comparación',questionHelp,policy),text,publicRules:facts.publicRules}};
 const first=initialPedagogicalWelcomeLog(config,'Comparación',1000);
 assert.deepEqual(first.map(row=>row.messageType),['GREETING','WELCOME']);
 assert.equal(first[1].welcomeVersion,2);
 assert.equal(first[1].publicRules.totalPoints,10);
 assert.deepEqual(initialPedagogicalWelcomeLog({...config,language:'fr'},'Comparación',1001).map(row=>row.messageType),['GREETING']);
 assert.equal(first.some(row=>'assessmentStatus'in row||'attempts'in row),false);
 const legacy=initialPedagogicalWelcomeLog({phases:[]},'Antiguo',2000);
 assert.deepEqual(legacy.map(row=>row.messageType),['GREETING']);
});
