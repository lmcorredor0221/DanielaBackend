'use strict';
const note='Primer criterio: resolvió con una pista.';
const correction='Tras revisar el procedimiento completo, verificó el resultado sin pistas.';
function fixture(){
  const row={id:'ev2',assignmentId:'a1',studentId:'E2',studentName:'E2 · desempeño intermedio',sessionId:'ses2',workshopTitle:'Ecuaciones lineales',
    proposal:{suggestedScore:3},status:'PENDING_REVIEW',revision:1,confirmedLevel:2,aiConfidence:83,criterionResults:[{criterionName:'Despeje consistente',score:3}],aiRationale:'Despeja x pero no verifica la igualdad.'};
  const component={componentId:'proc',label:'Procedimiento',maxPoints:1,earnedPoints:0.5,achievementBps:5000,weightBps:10000,helpFactorBps:10000,
    levels:[{levelId:'p',label:'Parcial',achievementBps:5000},{levelId:'t',label:'Completo',achievementBps:10000}]};
  const extra={...row,id:'ev3',assignmentId:'a2',sessionId:'ses3',workshopTitle:'Práctica de transferencia',scoringPolicy:'QUESTION_HELP_V1',itemResults:[
    {itemId:'q2',revision:4,points:0.5,maxPoints:1,status:'PARTIAL',highestDeliveredLevel:1,componentScoring:{components:[component]}},
    {itemId:'q1',revision:3,points:0,maxPoints:1,status:'INCORRECT'}]};
  const trace={traceId:'trace2',itemId:'q1',attemptNumber:2,eventCount:1,createdAt:'2026-03-04',reviewStatus:'OPEN',binding:{sessionId:'ses2',itemId:'q1',attemptNumber:2},
    events:[{stage:'NORMALIZE',event:'ABSTAIN',elapsedMs:8,data:{format:'fracción'}}],durationMs:8,terminalStatus:'AMBIGUOUS'};
  const interventions=[{id:'int2',studentId:'E2',title:'Álgebra',studentResponse:'x = 1/2 + 3',status:'OPEN',reason:'MATH_NOTATION_REMAINS_AMBIGUOUS',
    expectedRevision:6,verification:{details:{mathClarificationOnly:true,mathNormalization:{transcriptPreview:'1/2 + 3'}}}}];
  const plans=[], credits=[{id:'cred2',sourceItemId:'q1',exactPoints:'0.5',publishedDelta:'0.25'}];
  const draft={id:'draft-e2',revision:1,subjectId:'alg',sectionId:'sec',title:'E2 · Comprobar el despeje',status:'DRAFT',
    config:{title:'E2 · Comprobar el despeje',creationMode:'MANUAL',objective:'Comprobar la solución de una ecuación',phases:[]}};
  const failures={};
  return {failures,api({key,method,body,params}){
    if(key==='/evaluator/reviews/section/sec')return {evaluations:params.cursor?[row,extra]:[row],page:{limit:20,nextCursor:'p2',hasMore:!params.cursor}};
    if(key.startsWith('/evaluator/evaluations/'))return {success:true,evaluation:key.endsWith('/ev2')?row:extra};
    if(key==='/tutor/'+failures.block)return {httpStatus:403,error:'Acceso no autorizado al recurso sintético.'};
    if(key==='/tutor/interventions')return {interventions};
    if(key==='/tutor/interventions/int2/resolve'){interventions.length=0;return {success:true}}
    if(key==='/tutor/math-traces')return {traces:[trace]};
    if(key==='/tutor/math-traces/trace2')return {trace,replayInput:{original:'1/2 + 3'}};
    if(key==='/tutor/math-traces/trace2/review'){trace.reviewStatus=body.status;return {review:body}}
    if(key==='/remediation/plans')return {plans};
    if(key==='/remediation/sessions/ses2/diagnose'){
      plans.push({id:'plan2',status:'ACTIVE',sourceSessionId:'ses2',gaps:[{sourceItemId:'q1',diagnosis:'ACHIEVED_ASSISTED'}]});return {success:true};
    }
    if(key==='/remediation/plans/plan2/workshop')return {draft};
    if(key==='/academic/offering-capabilities')return {capabilities:[]};
    if(key==='/academic/subjects/alg/curriculum')return {subjects:[],concepts:[],objectives:[],criteria:[]};
    if(key==='/academic/competencies')return {competencies:[]};
    if(key==='/academic/subject-offerings')return {offerings:[]};
    if(key==='/authoring/drafts/draft-e2/generation/history')return {items:[],hasMore:false};
    if(key==='/authoring/drafts/draft-e2/generation/latest')return {operation:null};
    if(key==='/knowledge/subjects/alg/sources'||key==='/authoring/drafts/draft-e2/sources')return {sources:[]};
    if(key==='/authoring/questions')return {questions:Array.from({length:21},(_,i)=>({id:'q'+i,questionText:'Objetivo '+(i+1),purpose:'Practicar',expectedFormat:'texto'}))};
    if(key==='/authoring/drafts')return {drafts:[draft]};
    if(key==='/authoring/drafts/draft-e2')return {draft};
    if(/\/evaluator\/sessions\/ses[23]\/recovery/.test(key))return {credits:key.includes('ses2')?credits:[],recoveryPolicy:{workshopGradeCeiling:'4.5',maxExactPointsPerItem:'0.5',maxCourseExactDelta:'0.8'}};
    if(key==='/evaluator/recovery-credits/cred2/revert'){
      const comp={id:'rev2',compensatesId:'cred2',sourceItemId:'q1',exactPoints:'-0.5',publishedDelta:'-0.25'};credits.push(comp);return {success:true,compensatoryCredit:comp};
    }
    if(method==='POST' && /^\/evaluator\/reviews\/ev[23]\//.test(key)){
      const target=key.includes('ev2')?row:extra;
      if(key.endsWith('/revise')&&failures.next){
        const status=failures.next;delete failures.next;if(status===409)target.revision++;
        return {httpStatus:status,error:'No se guardó el cambio de prueba.'};
      }
      if(body.expectedRevision!==target.revision)return {httpStatus:409,error:{message:'Revisión antigua'}};
      if(key.endsWith('/approve')){target.status='APPROVED';target.finalScore=target.proposal.suggestedScore}
      if(key.endsWith('/publish')){target.status='PUBLISHED';target.publishedGrade={score:target.finalScore}}
      if(key.endsWith('/revise')){target.status='MODIFIED';if(body.score!=null){target.finalScore=body.score;target.confirmedLevel=body.level}}
      target.revision++;return {success:true,evaluation:target};
    }
  }};
}
async function run(t){
  const {test,go,check,see,count,same,loc,act,click,fill,select,submit,calls,shot,modal}=t;
  const detail='[data-testid="review-detail"]', score='[data-testid="review-official-grade"]', box='#overlay textarea[name="note"]';
  if(!t.supportOnly){
  await test(123,'Actualizó la bandeja, cargó la página siguiente y evitó repetir una evaluación ya presente.',async()=>{
    await go('review');await see(act('rvMore'));await click(act('rvRefresh'));await see(act('rvMore'));
    await click(act('rvMore'));await count(act('rvPick'),2);await count(act('rvMore'),0);
    same('Cursor de continuación',calls(/reviews\/section/,'GET').at(-1).params.cursor,'p2');
  });
  await test(124,'Abrió dos entregas y contrastó el criterio Despeje consistente, la propuesta de 3 y la ausencia de nota publicada para E2.',async()=>{
    await click(act('rvPick')+'[data-id="ev3"]');await see(detail+'[data-evaluation-id="ev3"]');
    await click(act('rvPick')+'[data-id="ev2"]');await check(detail,'Despeje consistente');await check(detail,'3 / 5');
    await check(detail,'no verifica la igualdad');await check(score,'Sin publicación');
  });
  await test(125,'La aprobación envió el comentario y la revisión 1. La nota no se publicó todavía.',async()=>{
    await fill('#review-note',note);await click(act('rvApprove'));await check(detail,'Aprobada');await check(score,'Sin publicación');
    same('Texto y revisión de aprobación',calls(/ev2\/approve/).at(-1).body,{expectedRevision:1,note});
    same('Sin publicación implícita',calls(/ev2\/publish/).length,0);
  });
  await test(128,'Publicó explícitamente la decisión inicial y comprobó la nota oficial de 3 sobre 5.',async()=>{
    await click(act('rvPublish'));await check(detail,'Publicada');await check(score,'3 / 5');
    same('Usa la revisión aprobada',calls(/ev2\/publish/).at(-1).body.expectedRevision,2);
  });
  await test(126,'Corrigió de 3 a 4 y volvió a 3, sin motivos heredados. Comprobó la confirmación, cancelación, error recuperable y conflicto al cambiar solo el nivel.',async()=>{
    await click(act('rvModify'));await see(box);await shot('H25');
    same('H25 · no reutiliza la justificación de la aprobación',await loc(box).inputValue(),'');
    await select('#overlay select[name=level]','3');await fill('#overlay input[name=score]',4);await submit();
    await see(box);same('No se corrige sin justificar',calls(/ev2\/revise/).length,0);
    const cancel='#overlay footer [data-act=modalClose]';
    await check(modal,'Nota publicada 3 / 5');await fill(box,'    ');await submit();await check(modal,'justifica esta decisión');
    await fill(box,correction);await submit();await check(modal,'Nota 3 → 4 / 5');await check(modal,'Nivel 2 → 3');await check(modal,correction);
    await shot('correccion-3-4');await click(cancel);await check(box,correction,'value');same('Cancelar no guarda',calls(/ev2\/revise/).length,0);
    await submit();t.fx.failures.next=503;await submit();await check('#toasts','No se guardó');await click(cancel);await check(box,correction,'value');
    await submit();await submit();await check(detail,'Corregida');await check(score,'3 / 5');
    same('Campos de revisión',calls(/ev2\/revise/).at(-1).body,{level:3,score:4,note:correction,expectedRevision:3});
    await click(act('rvPublish'));await check(score,'4 / 5');
    await click(act('rvModify'));await check(box,'','value');await fill('#overlay input[name=score]',3);
    const restored='Se comprueba de nuevo el resultado y se recupera la nota original.';
    await fill(box,restored);await submit();await check(modal,'Nota 4 → 3 / 5');await submit();await check(detail,'Corregida');await check(score,'4 / 5');
    await click(act('rvPublish'));await check(score,'3 / 5');await click(act('rvModify'));await check(box,'','value');
    await select('#overlay select[name=level]','2');await fill(box,'Solo se revisa el nivel de competencia.');await submit();
    await check(modal,'Nota 3 → 3 / 5');await check(modal,'Nivel 3 → 2');t.fx.failures.next=409;await submit();await check(detail,'Revisión 8');
    const prior=calls(/ev2\/revise/).length;await submit();await check(modal,'La evaluación cambió');same('Conflicto sin reenvío',calls(/ev2\/revise/).length,prior);
    await shot('conflicto-revision');await click(cancel);await click(cancel);await check(score,'3 / 5');
    same('Decisiones admitidas con motivo propio',calls(/ev2\/revise/).filter(r=>r.status===200).map(r=>r.body.note),[correction,restored]);
  });
  if(t.antes)return;
  await test(127,'Corrigió por separado el componente de procedimiento y una pregunta binaria, con sus revisiones de origen.',async()=>{
    await click(act('rvMore'));await click(act('rvPick')+'[data-id=ev3]');await count(act('rvReviseItem'),2);
    await click(act('rvReviseItem')+'[data-item=q2]');await select('#overlay select[name=component_proc]','t');await fill(box,correction);await submit();
    await click(act('rvMore'));await check(detail,'Revisión 2');same('Selección individual por componente',calls(/ev3\/revise/).at(-1).body.itemCorrections,[{itemId:'q2',expectedRevision:4,note:correction,componentLevels:[{componentId:'proc',levelId:'t'}]}]);
    await click(act('rvReviseItem')+'[data-item=q1]');await select('#overlay select[name=outcome]','CORRECT');await fill(box,correction);await submit();
    await click(act('rvMore'));await check(detail,'Revisión 3');same('Corrección binaria',calls(/ev3\/revise/).at(-1).body.itemCorrections[0].outcome,'CORRECT');
  });
  }
  const retry=act('rvSupportRetry'),inbox='#view .card:has(h3:text-is("Intervenciones pendientes"))',traces='#view .card:has(h3:text-is("Trazas de fallos matemáticos"))';
  await test(129,'Diferenció intervenciones inaccesibles de lista vacía, conservó las trazas, reintentó y resolvió el texto ambiguo de E2.',async()=>{
    t.fx.failures.block='interventions';
    if(t.supportOnly)await go('review');else await click(act('rvRefresh'));
    await see(inbox+' '+retry);await see(act('rvMathTrace'));await shot('fallo-intervenciones');
    await check(inbox,'No se pudieron consultar las intervenciones');await count(inbox+' :text("No hay intervenciones pendientes")',0);await count(traces+' '+retry,0);
    delete t.fx.failures.block;await click(inbox+' '+retry);await click(act('rvResolve'));await check('#overlay','x = 1/2 + 3');await check('#overlay','ambigua');
    await select('#overlay select[name=outcome]','CORRECT');await fill(box,correction);await submit();
    await check('#view','No hay intervenciones pendientes');same('Resolución explícita',calls(/int2\/resolve/).at(-1).body,{expectedRevision:6,outcome:'CORRECT',note:correction});
  }).catch(err=>{if(!t.antes)throw err;process.exitCode=1});
  await test(130,'Diferenció una denegación de trazas de una consulta sin fallos registrados. Tras reintentar, revisó la abstención y la entrada del segundo intento.',async()=>{
    t.fx.failures.block='math-traces';await click(act('rvRefresh'));await see(traces+' '+retry);await shot('fallo-trazas');
    await check(traces,'No se pudieron consultar las trazas');await count(traces+' :text("No hay fallos matemáticos")',0);
    await check(inbox,'No hay intervenciones pendientes');await count(inbox+' '+retry,0);
    delete t.fx.failures.block;await click(traces+' '+retry);await click(act('rvMathTrace'));await check('[data-testid=math-trace-events]','NORMALIZE · ABSTAIN');
    await click('summary:has-text("Entrada privada")');await check('details[open]','1/2 + 3');
    same('Solo la sección seleccionada',calls(/math-traces\/trace2$/,'GET').at(-1).params.sectionId,'sec');
  });
  if(t.supportOnly)return;
  await test(131,'Registró y cerró una revisión técnica sin nuevas escrituras de nota.',async()=>{
    const prior=calls(/\/evaluator\/reviews\//).length;
    await fill('[data-testid=math-trace-review-note]','Revisar fracción');await click(act('rvMathTraceReview')+'[data-status=REVIEWED]');await check('[data-testid=math-trace-review-status]','REVIEWED');
    await click(act('rvMathTraceReview')+'[data-status=CLOSED]');await see('[data-testid=math-trace-closed]');
    same('Dictámenes',calls(/trace2\/review/).map(r=>r.body.status),['REVIEWED','CLOSED']);same('Escrituras de nota',calls(/\/evaluator\/reviews\//).length,prior);
  });
  await test(132,'Descargó y leyó el JSON de traza con el identificador y la entrada de prueba.',async()=>{
    const pending=t.page.waitForEvent('download');await click(act('rvMathTraceExport'));const d=await pending;
    same('Nombre de descarga',d.suggestedFilename(),'math-trace-trace2.json');
    const data=JSON.parse(require('node:fs').readFileSync(await d.path(),'utf8'));same('Sesión y entrada',[data.trace.binding.sessionId,data.replayInput.original],['ses2','1/2 + 3']);
    t.write('traza.json',data);
  });
  await test(135,'Leyó topes de taller, ítem y curso y el crédito activo vinculado a la respuesta de E2.',async()=>{
    const q='[data-testid=teacher-recovery-ledger]';
    await check(q,'Tope del taller: 4.5');await check(q,'Máximo por ítem: 0.5');await check(q,'Tope asignatura: 0.8');await check('[data-credit-status=ACTIVE]','0.5 puntos');
  });
  await test(136,'Registró una compensación del crédito. La revisión posterior muestra el movimiento original revertido y su contrapartida.',async()=>{
    await click(act('rvRevertRecoveryCredit'));await fill('#overlay textarea[name=reason]','mal');await submit();
    same('Motivo breve bloqueado',calls(/cred2\/revert/).length,0);await fill('#overlay textarea[name=reason]',correction);await submit();
    await see('[data-credit-id=cred2][data-credit-status=REVERTED]');await check('[data-credit-status=REVERSAL]','compensa cred2');await count(act('rvRevertRecoveryCredit'),0);
  });
  await test(133,'Actualizó el diagnóstico de la sesión de E2 e identificó una habilidad lograda con ayuda para comprobar su autonomía.',async()=>{
    await click(act('rvDiagnose'));await check('[data-plan-id=plan2]','Logro con ayuda');await check('[data-plan-id=plan2]','autonomía');
    same('Consulta por estudiante, sección y materia',calls(/remediation\/plans$/,'GET').at(-1).params,{studentId:'E2',sectionId:'sec',subjectId:'alg'});
  });
  await test(134,'Preparó un borrador de refuerzo y comprobó que el editor recupera su título sin publicarlo.',async()=>{
    await click(act('rvPrepareRemediation'));await check('#toasts','El taller quedó en el editor');
    await t.shot('apertura-refuerzo');
    await check('input[name=title]','E2 · Comprobar el despeje','value');
    same('Una clave por preparación',Boolean(calls(/plan2\/workshop/)[0].body.idempotencyKey),true);
    same('No publica',calls(/authoring.*publish/).length,0);
  });
}
module.exports={fixture,run};
