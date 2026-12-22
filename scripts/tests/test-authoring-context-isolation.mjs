import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require=createRequire(import.meta.url),ts=require('typescript');
const sourcePath=new URL('../../mockup/js/views/docente/creator.js',import.meta.url);
const source=fs.readFileSync(sourcePath,'utf8');
const tree=ts.createSourceFile(sourcePath.pathname,source,ts.ScriptTarget.Latest,true);
function sourceOf(name){
 let found;const visit=node=>{if(ts.isFunctionDeclaration(node)&&node.name?.text===name)found=node;else if(!found)ts.forEachChild(node,visit)};
 visit(tree);if(!found)throw new Error(`No se encontró ${name} en creator.js`);return found.getText(tree);
}
let nextId=0;const sections={A:{id:'A',subjectId:'subject_A'},B:{id:'B',subjectId:'subject_B'}};
let state={session:{tenantId:'tenant_test',userId:'teacher_test'},ctx:{sectionId:'A'},creator:{workspaceId:'workspace_A',sectionId:'A',draftId:null,title:'Trabajo privado A',cfg:{creationMode:'AI'},log:[{r:'me',t:'Orientación privada A'}]}};
let failures=0,candidateModals=0,resolveLatest;
const App={ui:{f:{crDirty:true,crInput:'texto A',aiPreparation:{open:true,key:'tenant_test:teacher_test::legacy:A:workspace_A'}}},S:()=>state,
 mutate(fn){fn(state)},refresh(){},store:{save(){}},api:{get:()=>new Promise(resolve=>{resolveLatest=resolve})}};
const sandbox={App,S:()=>state,CR:()=>state.creator,Q:{section:id=>sections[id],sectionOfTeacher:()=>sections[state.ctx.sectionId]},
 U:{clone:value=>structuredClone(value),uid:prefix=>`${prefix}_${++nextId}`},UI:{close(){},toast(){}},
 generationProgressMessage(){return ''},rememberGenerationFailure(){failures++},showCandidateReviewModal(){candidateModals++},
 generationProgressSnapshot(){return null},e:value=>String(value),sessionStorage:{removeItem(){}},
 document:{querySelector(){return null}},setTimeout,structuredClone,crypto};
 sandbox.sessionStorage={removeItem(){},getItem(){return null},setItem(){}};
vm.createContext(sandbox);
// Load the editor's own initializers, including default language and state
// cleared on section changes. Keep the sandbox independent of the full DOM.
const initializers=new Set(['creatorContextEpoch','activeReading','creatorContextsBySection',
 'creatorWorkspaceId','activeTeacherSectionPreferenceKey','confirmedDraftBase','deferredCandidateReviews','workshopLanguages']);
function loadInitializer(node){
 if(ts.isVariableDeclaration(node)&&ts.isIdentifier(node.name)&&initializers.delete(node.name.text)){
  vm.runInContext('let '+node.getText(tree)+';',sandbox,{filename:'creator.js'});
 }else ts.forEachChild(node,loadInitializer);
}
loadInitializer(tree);
assert.deepEqual([...initializers],[]);
for(const name of ['enabledWorkshopLanguages','defaultLanguage','academicSectionContext','creatorContextScope','creatorContextKey','captureCreatorContext','creatorContextIsCurrent','readActiveTeacherSectionPreference','writeActiveTeacherSectionPreference','rememberCreatorSection','newCreatorWorkspace','clearCreatorUiContext','switchCreatorSection','aiPrepContextKey','recoverLatestAuthoringOperation'])
 vm.runInContext(sourceOf(name),sandbox,{filename:'creator.js'});

const owner=sandbox.captureCreatorContext();
assert.equal(sandbox.switchCreatorSection('B'),true);
assert.equal(state.ctx.sectionId,'B');
assert.equal(state.creator.title,'');
assert.equal(state.creator.cfg.lang,'es');
assert.equal(App.ui.f.aiPreparation,null);
assert.equal(App.ui.f.crInput,undefined);
state.creator.title='Trabajo privado B';
assert.notEqual(sandbox.aiPrepContextKey({...state.creator,workspaceId:'new_B'}),sandbox.aiPrepContextKey({...state.creator,workspaceId:'new_B_2'}));
assert.equal(sandbox.switchCreatorSection('A'),true);
assert.equal(state.creator.title,'Trabajo privado A');
assert.equal(state.creator.log[0].t,'Orientación privada A');
assert.equal(App.ui.f.aiPreparation?.open,true,'la preparación de A se recupera solo en el workspace A');
assert.equal(App.ui.f.aiPreparation?.key,'tenant_test:teacher_test::legacy:A:workspace_A');
assert.equal(sandbox.creatorContextIsCurrent(owner),false);

state.creator.draftId='draft_A';state.creator.workspaceId='workspace_A';
let release;App.api.get=()=>new Promise(resolve=>{release=resolve});
const pending=sandbox.recoverLatestAuthoringOperation('draft_A');
await new Promise(resolve=>setImmediate(resolve));
sandbox.switchCreatorSection('B');
release({operation:{id:'op_A',status:'FAILED',stage:'COHERENCE_REVIEW',progress:{errorCode:'AUTHORING_REVIEW_INCONSISTENT'}}});
await pending;
assert.equal(failures,0,'una respuesta tardía del curso A no debe mutar el creador del curso B');
assert.equal(state.ctx.sectionId,'B');
assert.equal(state.creator.generationDiagnostic,undefined);

state.creator.draftId='draft_B';state.creator.revision=1;
let releaseCompleted;App.api.get=()=>new Promise(resolve=>{releaseCompleted=resolve});
const pendingCompleted=sandbox.recoverLatestAuthoringOperation('draft_B');
await new Promise(resolve=>setImmediate(resolve));
sandbox.switchCreatorSection('A');
releaseCompleted({operation:{id:'op_late_B',status:'COMPLETED',baseRevision:1,candidate:{title:'Propuesta B ajena'}}});
await pendingCompleted;
assert.equal(candidateModals,0,'un candidato terminado de B no debe abrirse en A');
assert.notEqual(state.creator.pendingOperation?.id,'op_late_B');

console.log(JSON.stringify({status:'PASS',cases:['separación A→B y regreso A','asistente nuevo con clave propia por workspace','respuesta fallida tardía descartada','candidato completo tardío descartado'],databaseWrites:0,liveProviderCalls:0}));
