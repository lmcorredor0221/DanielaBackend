'use strict';
function fixture(){
  const history=[],pending=new Map();
  const setup={block:true,disconnect:false};
  function api({key,body,params,method}) {
    if(key==='/academic/sections/sec/workshop-weights')return {assignments:[
      {isGraded:true,title:'Ecuaciones',assignmentId:'a1'},{isGraded:true,title:'Cohorte pequeña',assignmentId:'a2'},{isGraded:false,title:'Práctica',assignmentId:'a3'}]};
    if(key==='/analytics/section/sec/gauss'){
      if(params.assignmentId==='a2')return {suppression:{isSuppressed:true,minCohortSize:5}};
      const adjusted=history.some(h=>h.kind==='APPLY'&&!h.isReverted);
      return {scaleMax:5,decimals:1,counts:{officialIncludedCount:6},statistics:{n:6,mean:adjusted?3.33:3.17,median:adjusted?3.7:3.5,standardDeviation:1.3},
        policy:{policy:{allowedModes:['POSITIVE_DELTA','TARGET_MEAN'],calibrationEnabled:true}},
        histogram:[0,0,1,0,1,0,1,0,2,1].map((count,i)=>({start:i/2,end:(i+1)/2,count,density:count/3})),
        normalReference:[0.02,0.08,0.22,0.30,0.26,0.12].map((density,x)=>({x,density}))};
    }
    const endpoint='/evaluator/sections/sec/calibrations';
    if(key===endpoint&&method==='GET'){
      if(params.requestKey&&setup.notFound){setup.notFound=false;return {httpStatus:404,error:'Todavía no hay recibo.'}}
      if(params.requestKey)return {receipt:{...pending.get(params.requestKey),replayed:true}};
      return {items:params.assignmentId==='a1'?history:[]};
    }
    const reverting=key.endsWith('/revert-preview')||key.endsWith('/revert');
    const impacts=Array.from({length:5},(_,i)=>({studentId:'E'+(i+1),appliedDelta:reverting?'-0.2':'0.2'}));
    if(key===endpoint+'/preview'||key.endsWith('/revert-preview'))return {
      status:reverting&&setup.block?'REVERSION_WOULD_DECREASE':'READY',before:{mean:3.17},after:{mean:body.parameters?.mode==='TARGET_MEAN'?3.5:3.33},
      snapshotHash:'snapshot-v'+history.length,policyRevision:setup.block?1:2,impacts,affectedCount:5,
      decreaseCount:reverting?5:0,allowDecreaseOnRevert:!setup.block};
    if(method==='POST' && (key===endpoint||key.endsWith('/revert'))){
      if(reverting && setup.block)return {httpStatus:409};
      const id='aj-'+(history.length+1),kind=reverting?'REVERT':'APPLY';
      if(reverting)history.find(h=>h.id===key.split('/').at(-2)).isReverted=true;
      const calibration={id,kind,sectionId:'sec',assignmentId:'a1',periodId:'p1',mode:'POSITIVE_DELTA',requestKey:body.requestKey,reason:body.reason,
        createdAt:Date.UTC(2026,2,4,10,history.length),actorId:'D',revertsId:reverting?key.split('/').at(-2):null};
      const result={calibration,affectedCount:5,items:impacts,replayed:false,status:reverting?'REVERTED':'APPLIED'};
      history.unshift({...calibration,affectedCount:5,isReverted:false});pending.set(body.requestKey,result);
      if(setup.disconnect){setup.disconnect=false;return {disconnect:true}}
      if(setup.omit){setup.omit=false;return {...result,calibration:{...calibration,id:undefined}}}
      return result;
    }
  }
  return {api,setup};
}
async function run(t){
  const {test,go,check,see,count,same,loc,act,click,fill,select,submit,calls,shot,modal,reload,key}=t;
  const assignment='#gauss-assignment-selector',hist='.cohort-gauss-history',msg='.cohort-gauss-receipt',kpis='.cohort-gauss-kpis';
  const adj=/sections\/sec\/calibrations$/,reason='Ensayo de compensación de 0,2 para la cohorte sintética.';
  async function preview(){
    await click(act('gaussSimulate'));await check(modal+' [name=value]','0.2','value');await submit();await check(modal,'Impacto estimado');
    await check(modal,'5 / 0');await check(modal,'3,3');
  }
  async function authorize(){
    await submit();await see(modal+' [name=reason]');await fill(modal+' [name=reason]',reason);await submit();
  }
  async function inspect(id,kind){
    const control=hist+' [data-act=gaussHistoryReceipt][data-calibration="'+id+'"]';
    await see(control);await check(control,['aria-label','Ver recibo de '+kind.toLowerCase()+' '+id],'attr');await key(control,'Enter');await check('#overlay',id);await check('#overlay',kind);
    await check('#overlay','5');await check('#overlay','Ecuaciones');await check('#overlay',kind==='Reversión'?'Restituir las notas de ensayo':reason);
    await check('#overlay','2026');if(kind==='Reversión'){await check('#overlay','Ajuste revertido');await check('#overlay','aj-1')}
    await shot('recibo-'+id);await t.page.keyboard.press('Escape');await count('#overlay [role=dialog]',0);
  }
  await test(137,'Alternó dos talleres calificables, excluyó la práctica, comprobó la privacidad del grupo pequeño y actualizó el taller de E2.',async()=>{
    await go('gauss');await see(kpis);await check('.cohort-gauss-history-wrap','Aún no hay ajustes');await see(assignment);await count(assignment+' option',2);await select(assignment,'a2');
    await check('#view','umbral de privacidad');await count('.cohort-gauss-bar',0);await select(assignment,'a1');await see(kpis);
    const refresh=t.page.waitForResponse(r=>r.url().includes('/gauss?')&&r.url().includes('assignmentId=a1'));
    await click(act('gaussReload'));await refresh;await see(kpis);same('Asignación renovada',calls(/gauss$/,'GET').at(-1).params.assignmentId,'a1');
  }).catch(async err=>{if(!t.antes)throw err;process.exitCode=1;await reload();await see(kpis);await check(assignment,'a1','value');});
  await test(138,'Comprobó media 3,2, mediana 3,5, seis notas, diez barras e intervalos y la referencia normal. La tabla refleja las frecuencias.',async()=>{
    await check(kpis,'3,2');await check(kpis,'3,5');await check(kpis,'1,3');await count('.cohort-gauss-bar',10);await see('path.cohort-gauss-normal');
    const counts=await loc('.cohort-gauss-chart-card tbody tr td:first-of-type').allTextContents();
    same('Por intervalo',counts.map(Number),[0,0,1,0,1,0,1,0,2,1]);
    const heights=await loc('.cohort-gauss-bar').evaluateAll(els=>els.map(e=>+e.getAttribute('height')));
    same('Dos estudiantes en la barra de mayor frecuencia',heights[8],heights[2]*2);
    await key(assignment,'Tab');await check('[aria-label^="Gráfico de distribución"]',true,'focus');
    await t.page.keyboard.press('Tab');await check('[aria-label^="Tabla de distribución"]',true,'focus');
    t.write('grafica.aria.txt',await loc('.cohort-gauss-chart-card').ariaSnapshot());
  });
  await test(139,'Simuló media 3,5 sin aplicar. El aumento de 0,2 confirmó cinco subidas y cero descensos.',async()=>{
    await select('#gauss-calibration-mode','TARGET_MEAN');await click(act('gaussSimulate'));await submit();await check(modal,'3,5');
    await click('#overlay footer [data-act=modalClose]');await count(hist,0);await select('#gauss-calibration-mode','POSITIVE_DELTA');await preview();
    same('Parámetros de los dos métodos',calls(/calibrations\/preview/).map(x=>x.body.parameters),[{mode:'TARGET_MEAN',targetMean:'3.5'},{mode:'POSITIVE_DELTA',delta:'0.2'}]);same('No aplica',calls(adj).length,0);
  });
  await test(140,'Rechazó un motivo corto. La confirmación envió el motivo de ensayo, instantánea y revisión, y se comprobó el aumento en la media.',async()=>{
    await submit();await fill(modal+' [name=reason]','Z');await submit();await check(modal,'al menos 5 caracteres');same('Sin cambios',calls(adj).length,0);
    await fill(modal+' [name=reason]',reason);await submit();await check(msg,'5 notas');await check(kpis,'3,3');
    const req=calls(adj)[0].body;same('Solicitud de aumento',[req.parameters,req.reason,req.policyRevision,req.expectedSnapshotHash],[{mode:'POSITIVE_DELTA',delta:'0.2'},reason,1,'snapshot-v0']);
  });
  await test(141,'Localizó el identificador del ajuste en la confirmación y abrió el recibo con Enter desde el historial tras recargar.',async()=>{
    await check(hist,'Vigente');await loc(hist).scrollIntoViewIfNeeded();await shot('H26');
    same('H26 · el identificador anidado debe verse en la confirmación',(await loc(msg).innerText()).includes('aj-1'),true);
    await reload();await check(hist,'aj-1');await inspect('aj-1','Ajuste');
  });
  await test(143,'Una política impeditiva bloqueó la reversión. Al habilitar la disminución se verificaron las cinco notas y la confirmación separada.',async()=>{
    await click(act('gaussRevertPreview'));await check(modal,'No permite disminución');await check(modal+' [type=submit]',true,'disabled');
    await shot('politica-bloqueada');await click('#overlay footer [data-act=modalClose]');t.fx.setup.block=false;
    await click(act('gaussRevertPreview'));await check(modal,'Permite disminución');await check(modal,'Notas que disminuirían');
    await submit();await check(modal,'disminución de 5 notas');same('No se modifica al simular',calls(/aj-1\/revert$/).length,0);
  });
  await test(144,'Revirtió el ajuste mediante justificación. Media restituida a 3,2 y dos comprobantes localizables por teclado tras recargar.',async()=>{
    await fill(modal+' [name=reason]','Restituir las notas de ensayo');await submit();await check(msg,'Reversión confirmada');await check(msg,'aj-2');await check(kpis,'3,2');
    await reload();await count(hist+' li',2);await check(hist,'Revertido');await count(act('gaussRevertPreview'),0);
    await inspect('aj-2','Reversión');await inspect('aj-1','Ajuste');same('Revisión de la política',calls(/aj-1\/revert$/)[0].body.policyRevision,2);
  });
  await test(142,'Recuperó respuestas perdida e incompleta con su clave original. Ante un 404 comprobó que consultar y cancelar no duplicaran el envío.',async()=>{
    t.fx.setup.disconnect=true;await preview();await authorize();await check(modal,'La respuesta no llegó');await shot('respuesta-perdida');
    await click(modal+' '+act('gaussRecoverPending'));await check('#overlay','aj-3');await check('#overlay','Recuperado');
    same('Solo una petición adicional',calls(adj).length,2);same('Clave del recibo',calls(adj,'GET').find(r=>r.params.requestKey)?.params.requestKey,calls(adj)[1].body.requestKey);
    await count(hist+' li',3);await t.page.keyboard.press('Escape');await count('#overlay form',0);
    t.fx.setup.omit=true;await preview();await authorize();await check(modal,'Falta verificar el recibo');
    const total=calls(adj).length;await submit();await check(modal,'Hay una solicitud sin verificar');same('No reenvía un acuse incompleto',calls(adj).length,total);
    await shot('acuse-incompleto');
    t.fx.setup.notFound=true;await click(modal+' '+act('gaussRecoverPending'));await check('#overlay','Solicitud sin recibo');
    same('Incluso tras 404, consultar no vuelve a enviar',calls(adj).length,total);
    await shot('sin-recibo');await click('#overlay footer [data-act=modalClose]');await click(modal+' '+act('gaussRecoverPending'));await check('#overlay','aj-4');await check('#overlay','Recuperado');
    same('Nueva consulta por la misma clave',calls(adj,'GET').at(-2).params.requestKey,calls(adj).at(-1).body.requestKey);
    same('Consultar no modificó más notas',calls(adj).length,total);
  });
}
module.exports={fixture,run};
