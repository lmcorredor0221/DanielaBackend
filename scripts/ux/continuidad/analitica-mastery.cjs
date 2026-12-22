'use strict';
function fixture(){
  const defaults={h1:80,h2:65,h3:50,target:70,urgent:40,minimum:3,freq:2,window:5,autonomy:60,early:'review',basic:'workshop',priority:'tutor',verify:'review',closure:2,group:3,prevalence:30,recoveryMode:'observe',passBps:6000,recoveryDays:30};
  const data={catalog:[{period:'p1',year:'2026-I',subject:'alg',title:'Álgebra',section:'sec',label:'Grupo A'}],current:{settings:defaults,revision:2,level:2},
    parent:{settings:{...defaults,h1:85}},allowed:Object.keys(defaults),history:[{revision:1,settings:{...defaults,h1:75},published:true,author:'Docente',at:1750000000000,reason:'Revisión del corte anterior'}],version:'v2'};
  return {api({key,body}){
    if(key==='/academic/mastery/read')return {...data,allowed:body.scope.section?data.allowed:[]};
    if(key==='/academic/mastery/save'){
      const revision=data.history[0].revision+2;
      const row={revision,settings:body.settings,author:'Docente',reason:body.reason,published:body.publish,at:Date.now()};
      data.history.unshift(row);if(body.publish)data.current={revision,settings:body.settings,level:3};
      data.version='v'+revision;return {revision};
    }
    if(key==='/academic/mastery/preview'){
      const {settings,evidence}=body;
      const weights=[100,settings.h1,settings.h2,settings.h3,0];
      const points=evidence.reduce((n,x)=>n+weights[x.category],0),count=evidence.filter(x=>!x.category).length;
      return {included:1,impact:{competencies:{valid:5,total:6,enough:4,before:3,after:2}},
        example:{n:evidence.length,points,counts:[count],ok:evidence.filter(x=>x.category!==4).length,
        state:'Ejemplo de aula',reason:'Ensayo de evidencia en distintos talleres',action:count===evidence.length?'review':'tutor'}};
    }
  }};
}
async function run(t){
  const {go,act,check,see,count,test,click,fill,select,submit,modal,calls,same,loc}=t;
  const tab=k=>click(act('mdTab')+'[data-tab='+k+']');
  const change=async map=>{for(const [k,v] of Object.entries(map)){
    if(typeof v==='number')await fill('#md-'+k,v);else await select('#md-'+k,v);
    await check('#md-'+k,String(v),'value');
  }};
  const save=()=>calls(/mastery\/save/);
  await test(113,'Verificó la plantilla de solo lectura y eligió periodo, materia y sección. En el grupo A se hereda la versión 2 de la materia.',async()=>{
    await go('mastery');await check('.md','Política institucional');await check('#md-h1',true,'disabled');
    for(const [field,val,title] of [['period','p1','periodo'],['subject','alg','materia'],['section','sec','sección']]){
      await select('.md-scopes [data-field='+field+']',val);await check('.md','Política '+(field==='period'?'del ':'de la ')+title);
    }
    same('Ámbito consultado',calls(/mastery\/read/).at(-1).body.scope,{period:'p1',subject:'alg',section:'sec'});
    await check('.md-chip','Versión 2 · Materia');await see(act('mdDraft'));
  });
  await test(119,'Comparó el historial, recuperó la primera revisión como borrador y después adoptó valores superiores sin publicar.',async()=>{
    await tab('history');await click('.md-grant summary');await check('.md-grant','Revisión del corte anterior');await click(act('mdRestore'));
    await check('#md-h1','75','value');await click(act('mdParent'));await check('#md-h1','85','value');same('Sin escritura',save().length,0);
  });
  await test(114,'Impide dar más crédito con ayudas adicionales y admite la secuencia 90, 70 y 45.',async()=>{
    await fill('#md-h2',98);await check('#md-status','no puede aumentar');await check(act('mdDraft'),true,'disabled');
    await change({h1:90,h2:70,h3:45});await check('#md-status','Cambios sin publicar');
  });
  await test(115,'Rechazó prioridad superior al seguimiento y ventana insuficiente. Aceptó seis parámetros de evidencia coherentes.',async()=>{
    await fill('#md-urgent',88);await check('#md-status','por debajo');await fill('#md-urgent',38);
    await fill('#md-minimum',8);await check('#md-status','ventana');await change({target:72,urgent:38,minimum:4,freq:3,window:6,autonomy:65});
    await check('#md-status','Cambios sin publicar');
  });
  await test(116,'Relacionó dificultad inicial con tutor, brecha focal con revisión, prioritaria con ambos recursos y autonomía con taller.',async()=>{
    await tab('support');await change({early:'tutor',basic:'review',priority:'both',verify:'workshop'});await count('#md-verify option',2);
  });
  await test(117,'Comprobó el mínimo de dos estudiantes y ajustó cierre, tamaño del grupo y prevalencia.',async()=>{
    await fill('#md-group',1);await check('#md-status','intervalos');await change({closure:3,group:4,prevalence:25});await check('#md-status','Cambios sin publicar');
  });
  await test(118,'Revisó cinco formas de recuperación y eligió aprobación docente, mínimo 65 % y plazo 14 días. El mínimo mostrado fue 3,25.',async()=>{
    await tab('recovery');await count('#md-recoveryMode option',5);
    for(const m of ['legacy','off','observe','auto','teacher'])await change({recoveryMode:m});
    await change({passBps:65,recoveryDays:14});await check('#md-floor','3,25');await check('#md-floor','Aprobación docente');
  });
  await test(120,'Guardó los parámetros en un borrador sin alterar la versión vigente y lo recuperó desde el historial.',async()=>{
    await click(act('mdDraft'));await check('.md','guardada como borrador');await check('.md-chip','Versión 2');await check('#md-h1','80','value');
    const req=save()[0].body;
    same('Borrador de sección con valores personalizados',req,{scope:{period:'p1',subject:'alg',section:'sec'},version:'v2',publish:false,reason:'',
      settings:{h1:90,h2:70,h3:45,target:72,urgent:38,minimum:4,freq:3,window:6,autonomy:65,early:'tutor',basic:'review',priority:'both',verify:'workshop',closure:3,group:4,prevalence:25,recoveryMode:'teacher',passBps:6500,recoveryDays:14}});
    await tab('history');await click(act('mdRestore')+'[data-i="0"]');await check('#md-h3','45','value');
  });
  await test(122,'Simuló ejemplos en talleres distintos, cambió una respuesta autónoma a una con ayuda y leyó el nuevo diagnóstico de prueba.',async()=>{
    await click(act('mdTry'));await check('#md-impact','3 → 2');await check('#md-result','45 / 100');
    await select('[data-chg=mdExample]',4);await check('#md-result','100 / 100');await select('[data-trial] >> nth=0',1);
    await check('#md-result','290 puntos entre 3 preguntas');await check('#md-result','67 %');
    same('Evidencia por taller',calls(/mastery\/preview/).at(-1).body.evidence,[{assignmentId:'0',category:1},{assignmentId:'1',category:0},{assignmentId:'2',category:0}]);
    await t.shot('simulador');await click('#overlay footer [data-act=modalClose]');
  });
  await test(121,'Comprobó las diferencias y el motivo obligatorio, publicó para la sección y verificó su versión y motivo en el historial.',async()=>{
    await click(act('mdReview'));await check(modal,'Acierto con una ayuda');await check(modal,'Modalidad de recuperación');
    await check(modal+' textarea',['minlength','5'],'attr');await check(modal+' textarea',['maxlength','500'],'attr');
    const reason='Priorizar la autonomía en la siguiente actividad.';await fill(modal+' textarea',reason);await submit();await check('#view .md','publicada.');
    same('Justificación y ámbito de la publicación',[save().length,save()[1].body.publish,save()[1].body.scope.section,save()[1].body.reason],[2,true,'sec',reason]);
    await check('.md-chip','Sección');await tab('history');await check('.md-grant >> nth=0',reason);
  });
}
module.exports={fixture,run};
