'use strict';
const title='Ecuaciones lineales',criterion='Comprueba la igualdad al sustituir',target='Despejar y verificar la incógnita';
const links={competencies:[{id:'c',name:'Razonamiento'}],concepts:[{id:'x',name:'Despeje'}],objectives:[{id:'o',name:target}],criteria:[{id:'k',name:criterion}]};
const source={assignmentId:'a1',title,number:1,version:1,cutId:'c1',itemId:'q1',question:'Si x + 4 = 7, ¿cómo compruebas tu solución?',language:'es',hint:'Sustituye el valor de x.',links};
const next={...source,assignmentId:'a2',itemId:'q2',number:2,title:'Razones',question:'Si 3x = 12, ¿qué valor hace verdadera la igualdad?'};
const settings={h1:80,h2:65,h3:50,target:70,urgent:40,minimum:3,freq:2,window:5,autonomy:60,early:'review',basic:'workshop',priority:'tutor',verify:'workshop',closure:2,group:2,prevalence:30,recoveryMode:'teacher',passBps:6000,recoveryDays:30};
const rows=['E1','E2'].map((studentId,i)=>({axis:'criteria',id:'k',name:criterion,studentId,n:3,total:3,ok:3,counts:i?[1,2,0,0,0]:[0,1,2,0,0],
  points:i?260:210,state:'Verificar autonomía',attempts:2,assisted:2,action:'workshop',reason:'Comprobar sin pistas en un contexto nuevo.',
  evidence:[{itemId:'q3',assignmentId:'a2',criterion:'k',category:i?0:2},{...next,criterion:'k',category:i?1:2},{...source,criterion:'k',category:1}]}));
const people=['E1 · Inicial','E2 · Intermedio','E3 · Avanzado'].map((name,i)=>({id:'E'+(i+1),name,
  levels:[{...links.competencies[0],level:i+1,independent:i,assisted:3-i}]}));
const references=people.slice(0,2).flatMap(({id},i)=>[source,next].map((item,j)=>({assignmentId:item.assignmentId,itemId:item.itemId,studentId:id,
  helps:j&&!i?2:1,level:i+1,evaluationId:j?'raz'+id:i?'ev2':'ev1',planStatus:'ACTIVE'})));
const focus={id:'f',links,common:true,repeated:true,state:'autonomy',count:2,denominator:3,sources:[source,next],refs:references};
function recovery(student){
  return {student,session:'old-'+student,title:'Despeje inicial',name:criterion,item:'q0',number:3,criterion:'k',at:1760000000000,canValidate:true,
    score:2.5,version:2,seq:8,practice:{correct:true,helps:1},record:{state:'open',mode:'teacher',base:2.5,before:2.5,target:3,trial:2.75,minimum:2,passBps:6000,
      message:'Se requiere otra comprobación.',recommendation:[{item:'q0',action:'workshop',reason:'Verificar en otra situación'}],
      steps:[{item:'q0',verified:1,evidence:[{origin:'digital',outcome:'verified',task:'Sustitución en línea',at:1760000000000,ratio:7500}]}]}};
}
function classroom(c,cmd){
  if(cmd.session!==c.session||cmd.version!==c.version||cmd.seq!==c.seq)throw Error('Caso o versión inadecuada');
  const r=c.record,s=r.steps[0];c.seq++;
  if(cmd.action==='verify'){
    const valid=['own','access'].includes(cmd.support);
    s.evidence.push({origin:'class',outcome:valid?'verified':'assisted',at:Date.parse(cmd.date),reason:cmd.reason,task:cmd.task,ratio:cmd.ratio,key:cmd.request});
    if(valid&&cmd.ratio>=6000){r.state='proposed';r.trial=3.25;s.verified=2;s.closed=true;r.message='Equivalencia pendiente de aprobación.'}
  }else if(cmd.action==='approve'&&r.state==='proposed'){r.state='applied';c.score=r.target;r.message='Recuperación aplicada.'}
  else if(cmd.action==='reverse'&&r.state==='applied'){r.state='reversed';c.score=r.before;r.message='Se revirtió el cambio de nota.'}
  else throw Error('Transición inválida');
  return {success:true};
}
function reinforcement(interventions){
  const pair=people.slice(0,2).map((p,i)=>({...p,helps:i?1:2,level:i+1,decision:{revision:3,settings,row:rows[i]}}));
  const context={...source,source:source.question,state:'autonomy',scenario:'Una cantidad aumentada en cuatro da siete.'};
  const material={scenario:'Dos entradas y un recargo cuestan 16.',question:'Si el recargo es 4, ¿cuánto cuesta cada entrada?',
    expected:'6 por entrada, pues 2 × 6 + 4 = 16.',hints:['Identifica la cantidad desconocida.','Retira el recargo.','Reparte lo que queda en dos.'],opening:'¿Qué representa la incógnita?'};
  const checks=[{...material,scenario:'Tres cajas y dos bolsas de una unidad contienen 17 piezas.',question:'¿Cuántas piezas hay en cada caja?',expected:'5 piezas en cada caja.',hints:['Identifica la cantidad desconocida.','Quedan dos piezas sueltas.','Reparte en tres cajas.']},
    {...material,scenario:'Cuatro billetes y un suplemento de 5 suman 33.',question:'¿Cuál era el precio de un billete?',expected:'7 por billete.',hints:['Dibuja los billetes iguales.','Quita el suplemento.','Reparte en cuatro partes.']}];
  const history=[{id:'old',createdAt:1760000000000,approved:false}];
  const prior={proposal:{target:context,people:[pair[1]],material,resources:['workshop'],strategy:'Borrador previo de práctica con entradas.',mode:'guided',dueDate:1760500000000},approved:false,batchId:'old'};
  let batch;
  return (step,body)=>{
    if(step==='preview')return {common:true,sourceTitle:title,target:context,people:pair,answers:{E1:'3',E2:'3 + 4 = 7'},history,signature:'sig-1'};
    if(step==='summary'){
      if(body.batchId==='old')return prior;
      if(body.batchId===batch?.batchId)return batch;
      throw Error('Intervención desconocida');
    }
    if(step==='prepare'){
      batch={batchId:'b2',approved:false,proposal:{...body,target:context,people:pair.filter(p=>body.studentIds.includes(p.id)),material:{...material,checks}}};
      return batch;
    }
    if(body.batchId!==batch?.batchId)throw Error('Lote distinto');
    if(step==='confirm'){
      const meta={id:'b2',focusId:'f',approved:true,createdAt:Date.now(),concept:'Despeje',assigned:1,total:2};
      batch.approved=true;batch.proposal.material=body.material;history.unshift(meta);interventions.push(meta);
      batch.deliveries=[{studentId:'E2',resource:'workshop',status:'ASSIGNED',progress:'ASSIGNED',lastAt:Date.now()},
        {studentId:'E2',resource:'tutor',status:'FAILED',message:'Tutor pendiente de aprovisionar'}];
      return batch;
    }
    if(step==='retry'){
      Object.assign(batch.deliveries[1],{status:'ASSIGNED',progress:'ACTIVE',lastAt:Date.now()});
      interventions[0].assigned=2;
      return batch;
    }
    throw Error('Paso desconocido '+step);
  };
}
function fixture(){
  const review=require('./analitica-review.cjs').fixture();
  const recoveries=[recovery('E1'),recovery('E2')],interventions=[];
  const group=reinforcement(interventions);
  const assignments=[source,next].map(i=>({id:i.assignmentId,title:i.title,publishedVersion:1,isGraded:true}));
  const students=people.map((s,j)=>({...s,assignments:assignments.map((a,i)=>({assignmentId:a.id,title:a.title,
    totalItems:3,resolvedItems:3,totalAttempts:4,totalHints:j===1?1:0,sessionStatus:'COMPLETED',
    publishedGrade:i?[2,3,4][j]:[2.5,null,4.5][j],evaluationStatus:!i&&j===1?'PENDING':'PUBLISHED',evaluationId:!i&&j===1?'ev2':undefined}))}));
  const learningMap={questions:[source,next],rows:Object.keys(links).flatMap(axis=>[false,true].map(strong=>({
    axis,...(strong?{id:'second-'+axis,name:'Cálculo mental'}:links[axis][0]),questions:strong?[1]:[0,1],expected:3,closed:3,
    distribution:axis==='competencies'?(strong?[3,0,0,0,0]:[1,1,1,0,0]):(strong?[3,0,0,0]:[1,2,0,0])})))};
  const data={sectionId:'sec',cuts:[{id:'c1',name:'Primer corte'}],students:people,focuses:[focus],counts:{affected:2,evaluated:3,ongoing:0},
    asOf:1760000000000,mastery:{settings,rows,revision:3},learningMap,recoveries,interventions};
  return {api(rec){
    const {key,params,body}=rec;
    if(key==='/evaluator/sections/sec/results')return {section:{subjectName:'Álgebra',groupName:'A'},assignments,
      students:params.studentId?students.filter(s=>s.id===params.studentId):params.cursor?students.slice(1):students.slice(0,2),page:{hasMore:!params.cursor,nextCursor:'final'}};
    if(key==='/analytics/section/sec')return {competencies:[{name:'Razonamiento',evaluatedStudents:3,averageMasteryPercentage:60}]};
    if(key==='/insight/student/E2')return {profile:{competencies:[{name:'Razonamiento',currentLevel:2,independentEvidenceCount:1,assistedEvidenceCount:2}]}};
    if(key==='/evaluator/sections/sec/learning-gaps'){
      if(params.itemId)return {sectionId:'sec',item:params.itemId==='q1'?source:next,
        evidence:[{studentId:'E1',published:true,status:'CORRECT',helps:2,level:1},{studentId:'E2',published:true,status:'CORRECT',helps:1,level:2,answer:'x = 4, pues 3 por 4 es 12.',evaluationId:'razE2'},
          {studentId:'E3',published:true,status:'CORRECT',helps:0,level:3}]};
      return data;
    }
    if(key==='/evaluator/sections/sec/classroom-review')return classroom(recoveries[1],body);
    if(key.startsWith('/remediation/groups/'))return group(key.split('/').at(-1),body);
    return review.api(rec);
  }};
}
async function run(t){
  const {test,go,check,see,count,same,act,click,fill,select,submit,calls,shot,modal,key}=t;
  const results=act('dgTab')+'[data-view=results]',diag=act('dgTab')+'[data-view=diagnosis]',open=act('openStudent')+'[data-id=E2]';
  const detail='[data-testid=review-detail][data-evaluation-id=ev2]',matrix='#dg-matrix',panel='#dg-detail',close='#overlay footer [data-act=modalClose]';
  const pressed=q=>check(q,['aria-pressed','true'],'attr');
  await test(87,'Alternó entre el diagnóstico y los resultados de la sección A con el estado de la pestaña y el contenido sincronizados.',async()=>{
    await go('group');await see('#dg-map');await pressed(diag);await click(results);await pressed(results);await see(open);
    await click(diag);await see('#dg-map');await count('.dg-tabs .on',1);await click(results);await pressed(results);await see(open);
  });
  await test(88,'Cargó la segunda página sin duplicar a E2 y contrastó su media con los dos promedios por taller. La nota pendiente quedó fuera.',async()=>{
    await count(act('openStudent'),2);await click(act('groupResultsMore'));await count(act('openStudent'),3);
    await check('#view tr:has('+open+')','3.00 / 5');await check('#view tr:has('+open+')','2/2');
    const row='#view .card:has(h3:text-is("Rendimiento por taller")) tbody tr';
    await check(row+':first-child','3.50 / 5 (2 notas)');await check(row+':last-child','3.00 / 5 (3 notas)');
    await check('#view .grid.g4','6/6');await check('#view .grid.g4','3.20 / 5');await check('#view','60 %');
    same('Cursor de alumnado',calls(/\/results$/,'GET').at(-1).params.cursor,'final');
  });
  await test(89,'Abrió la evaluación ev2 desde la tabla y después eligió la ficha individual de E2.',async()=>{
    await click(act('openStudentReview'));await see(detail);await shot('desde-tabla');await go('group/results');await click(open);
    await check('#view','E2 · Intermedio');await check('#view','Resultados por taller');
    same('Estudiante consultado',calls(/\/results$/,'GET').at(-1).params.studentId,'E2');
  });
  await test(90,'Distinguió evaluación pendiente y nota publicada, 2 talleres completos, 8 respuestas y 2 ayudas, junto con el nivel 2 de 3.',async()=>{
    await check('#view tbody tr:first-child','3/3 preguntas resueltas');await check('#view tbody tr:first-child','Sin nota oficial publicada');
    await check('#view tbody tr:last-child','3.00 / 5');await check('#view tbody tr:last-child','Nota publicada');
    await check('#view','8 respuestas evaluables · 2 ayudas registradas');await check('#view','2/3');await check('#view','1 independiente(s), 2 asistida(s)');
  });
  await test(91,'Desde la ficha abrió la revisión de E2, identificada por el taller y la evaluación ev2.',async()=>{
    await click(act('stReview')+'[data-id=ev2]');await see(detail);await check(detail,'E2 · desempeño intermedio');await check('#view',title);
  });
  await test(92,'Eligió el primer corte, filtró por autonomía y buscó a E2. Verificó la búsqueda sin coincidencias y su recuperación.',async()=>{
    await go('group');await select('#dg-cut','c1');await check(matrix,'Último nivel confirmado');
    same('Corte solicitado',calls(/\/learning-gaps$/,'GET').at(-1).params.cutId,'c1');
    await select('#dg-filter','autonomy');await fill('#dg-search','imposible');await check('#view','Prueba otro nombre');
    await fill('#dg-search','INTERMEDIO');await count(matrix+' tbody tr',1);await check(matrix,'E2');await check(panel,'Logro con apoyo');
  });
  await test(93,'Comprobó la vinculación del mismo foco con competencia, concepto, objetivo y criterio, separando nivel 3 de autonomía.',async()=>{
    await fill('#dg-search','');await select('#dg-filter','');
    for(const [axis,linksOfAxis] of Object.entries(links)){
      const q='#dg-'+axis;await click(q);await pressed(q);await check('#dg-map button.lm-row >> nth=0',linksOfAxis[0].name);
      await check('#dg-map .lm-key',axis==='competencies'?'Nivel 3':'Logro autónomo');
    }
    await check('.lm-context',criterion);
  });
  await test(94,'Cambió entre dos preguntas de talleres diferentes para el mismo criterio y comprobó la sugerencia de un intento sin pistas.',async()=>{
    await click('#dg-row-0');await count('#dg-source option',2);await check(panel,source.question);await select('#dg-source',1);
    await check(panel,next.question);await check(panel+' h3',next.title);await check('.dg-advice','primer intento independiente');await check('.dg-advice',criterion);
  });
  await test(95,'Consultó en la matriz las evidencias asistidas e independientes de E2, el nivel de E3 y el regreso por foco del teclado.',async()=>{
    await click(act('dgMatrix'));await check(matrix,true,'focus');await count(matrix+' tbody tr',3);const row=matrix+' tr:has('+open+')';
    await check(row,'2/3');await check(row,'1 indep. · 2 asist.');await check(matrix+' tbody tr:last-child','Sin foco asociado');
    await shot('matriz');await click(act('dgBack'));await check('#dg-cut',true,'focus');
  });
  await test(98,'Contrastó la respuesta y la ayuda de E2 con los niveles 1 y 3 de los otros estudiantes y comprobó la referencia exacta de la pregunta.',async()=>{
    await click(act('dgProof'));await check('.dg-proof','3 por 4 es 12');await check('.dg-proof tr:nth-child(2)','Correcta · 1 ayuda');
    for(let i=1;i<=3;i++)await check('.dg-proof tbody tr:nth-child('+i+')',i+'/3');
    same('Fuente y alcance',calls(/\/learning-gaps$/,'GET').at(-1).params,{assignmentId:'a2',itemId:'q2',cutId:'c1'});
  });
  await test(96,'Desde el foco de autonomía abrió la entrega de E2 y volvió al diagnóstico con el mismo corte y la misma pregunta.',async()=>{
    await click(close);await select('#dg-source',0);await click(act('dgReview')+'[data-student=E2]');await see(detail);
    await check(detail,'E2 · desempeño intermedio');await check('#view',title);await shot('desde-diagnostico');await click(act('goGroup'));await check(panel,source.question);await check('#dg-cut','c1','value');
  });
  await test(97,'Comprobó la meta, los participantes y la salida sin pistas de la guía. Chromium inició la impresión sin crear una asignación.',async()=>{
    await click(act('dgPlan'));await check('.lm-plan',target);await check('.lm-plan',source.question);await check('.lm-plan','Salida individual sin pistas');await check('.lm-plan','E2');
    let printed=0;await t.page.exposeFunction('testPrint',()=>printed++);
    await t.page.evaluate(()=>window.addEventListener('beforeprint',window.testPrint,{once:true}));
    const before=calls(/./).length;await click(act('dgPrint'));await t.page.evaluate(()=>Promise.resolve());
    same('Evento beforeprint',printed,1);same('Ninguna escritura',calls(/./).length,before);
  });
  await test(99,'Cambió los órdenes de prioridad y autonomía y, por competencia, los de nivel 3. El primer elemento se invirtió según el porcentaje.',async()=>{
    await click(close);
    for(const axis of ['criteria','competencies']){
      await click('#dg-'+axis);
      for(const [order,strong] of [['high',true],['low',false],['priority',false]]){
        await select('#lm-order',order);await check('button.lm-row >> nth=0',strong?'Cálculo mental':links[axis][0].name);
      }
    }
  });
  await test(100,'Abrió la fortaleza sin brechas, volvió a su fila, consultó todos los focos y recuperó los filtros de E2.',async()=>{
    await select('#dg-filter','autonomy');await fill('#dg-search','Intermedio');await click('#lm-row-1');
    await check('.lm-empty','Sin brechas registradas');await check('#dg-search','','value');await click(act('dgMapBack'));await check('#lm-row-1',true,'focus');
    await click(act('dgMapAll'));await check('.lm-context','Todos los focos del grupo');await click(act('dgRestore'));
    await check('#dg-search','Intermedio','value');await check('#dg-filter','autonomy','value');await count(matrix+' tbody tr',1);
  });
  await test(101,'Cambió de E1 a E2, comprobó 260 puntos en 3 preguntas y contrastó las ayudas con el diagnóstico de autonomía sin atribuir una brecha de comprensión.',async()=>{
    await fill('#dg-search','');await select('#dg-filter','');await click('#dg-criteria');await click('[data-priority="1"]');
    await click('.mx-help > summary');await check('#mx-current','210 ÷ 3');await select('[data-chg=mxPerson]',1);
    await check('#mx-current','260 ÷ 3');await check('#mx-current','No hay una brecha de comprensión confirmada');await click('#mx-current .mx-proof summary');
    await check('#mx-current','1 ayuda · 80 pts');await count('#mx-current .mx-proof li',3);await shot('prioridad-e2');
    await click('.mx-help > summary');await click(act('mxToggle')+'[data-row="1"]');await check('#mx-row-1','Verificar autonomía');
    await click('#mx-row-1 .mx-proof summary');await count('#mx-row-1 li',3);
  });
  const rg='#overlay .rg-dialog',step=n=>rg+' [data-step='+n+']',input=n=>rg+' [name='+n+']';
  const person=n=>input('person')+'[value='+n+']',res=n=>input('resource')+'[value='+n+']';
  const proposal=()=>calls(/groups\/prepare$/).at(-1).body,confirm=()=>calls(/groups\/confirm$/);
  const strategy='E2 explicará qué operación deshace el recargo y verificará el precio al sustituir.';
  const change={scenario:'Una promoción ofrece cinco entradas y cobra un recargo de 2. En total se pagan 42.',
    question:'¿Cuánto cuesta cada entrada? Comprueba el valor sustituyéndolo en la suma.',
    expected:'Cada entrada cuesta 8 porque 5 × 8 + 2 = 42.',hints:['Nombra el precio desconocido.','Aísla el importe de las cinco entradas.','Divide el importe restante por cinco.']};
  const opening='¿Qué parte del precio total corresponde a las entradas?';
  await test(102,'Revisó la pregunta y la respuesta de E2. Excluyó a E1 y comprobó que no se pudiera continuar sin elegir al menos una persona.',async()=>{
    await click('#dg-detail '+act('rgOpen'));await check('#rg-count','2 de 2');
    same('Selección de grupo',calls(/groups\/preview$/).at(-1).body,{sectionId:'sec',cutId:'c1',focusId:'f'});
    await click(rg+' .rg-source summary');await check(rg+' .rg-source',source.question);
    const row='.rg-row:has([value=E2])';await click(row+' summary');await check(row,'3 + 4 = 7');
    await click(person('E1'));await click(person('E2'));await check(step('prepare'),true,'disabled');await check('#rg-summary','Selecciona estudiantes');
    await click(person('E2'));await check('#rg-count','1 de 2');await check(person('E2'),true,'checked');await count(person('E1')+':checked',0);
  });
  await test(103,'Probó solo taller, solo tutor y ambos. Validó la orientación y la fecha antes de pedir una variante de IA exclusiva para E2.',async()=>{
    await check(res('workshop'),true,'checked');await check('#rg-summary','1 talleres · 0 tutorías');
    await click(res('workshop'));await check('#rg-summary','Elige al menos un recurso');await click(res('tutor'));await check('#rg-summary','0 talleres · 1 tutorías');
    await count('#rg-date:visible',0);await click(res('workshop'));await see('#rg-date');await fill(input('strategy'),'Breve');await check(step('prepare'),true,'disabled');
    await fill(input('strategy'),strategy);await fill(input('due'),'2020-01-01');await check(step('prepare'),true,'disabled');
    const date='2035-04-15';await fill(input('due'),date);await click(input('ai'));await check('#rg-summary','1 talleres · 1 tutorías');
    await shot('preparacion');await click(step('prepare'));await check(rg,'Propuesta de IA');await check(rg,'Sin peso en la nota');
    const {requestId,...body}=proposal();same('Solicitud identificada',!!requestId,true);
    same('Tutor y taller en hora de Colombia',body,{sectionId:'sec',cutId:'c1',focusId:'f',studentIds:['E2'],resources:['tutor','workshop'],mode:'ai',strategy,
      dueDate:Date.parse(date+'T23:59:59-05:00'),signature:'sig-1'});
    same('Preparar todavía no asigna',confirm().length,0);
  });
  await test(104,'Adaptó el contexto y la pregunta de transferencia, la evidencia reservada para el docente y las tres pistas.',async()=>{
    await check(rg,'Solo para revisión docente');await click(rg+' .rg-source summary');
    for(const n of ['scenario','question','expected']){await fill(input(n),change[n]);await check(input(n),change[n],'value')}
    for(const [i,h] of change.hints.entries()){await fill(input('hint'+i),h);await check(input('hint'+i),h,'value')}
    await check(step('confirm'),true,'disabled');
  });
  await test(105,'Alternó la práctica guiada y comprobó la aparición de un caso adicional para conservar dos verificaciones independientes.',async()=>{
    const checks=rg+' textarea[name^=check][name$=scenario]:enabled';
    await count(checks,1);await check(input('check1scenario'),true,'disabled');await click(input('guidedFirst'));await count(checks,2);
    await check(input('check0expected'),'5 piezas en cada caja.','value');await check(input('check1expected'),'7 por billete.','value');
    await click(input('guidedFirst'));await count(checks,1);await click(input('guidedFirst'));await check(rg,'no acumula créditos parciales');
    await count(rg+' [name^=check][name*=hint]:enabled',6);
  });
  await test(106,'Requirió revisión del taller y del tutor. Una sola confirmación llevó la apertura revisada, los dos casos y el contenido editado al lote individual.',async()=>{
    await fill(input('opening'),opening);await click(input('approvedWorkshop'));await check(step('confirm'),true,'disabled');
    await click(input('approvedTutor'));await check(step('confirm'),'Aprobar y asignar a 1');await shot('aprobacion');await click(step('confirm'));
    await check(rg,'1 de 2 entregas confirmadas');await check(rg,'Tutor pendiente');await count(rg+' tbody tr',1);await check(rg+' tbody tr','E2');
    const {material,...cmd}=confirm()[0].body,{checks,...edit}=material;
    same('Autorización del lote',cmd,{batchId:'b2',teacherConfirmed:true,reviseDraft:false});same('Ejercicio y apertura',{...edit},{...change,opening,guidedFirst:true});
    same('Dos casos con tres pistas',checks.map(c=>[c.expected,c.hints.length]),[['5 piezas en cada caja.',3],['7 por billete.',3]]);
  });
  await test(107,'Consultó el estado, reintentó el tutor pendiente y confirmó dos entregas sin otra aprobación. Comprobó el regreso al mapa.',async()=>{
    await click(step('refresh'));await check(rg,'Tutor pendiente');await click(step('retry'));await check(rg,'2 de 2 entregas confirmadas');
    await check(rg+' tbody tr','En curso');await count(step('retry'),0);await click(rg+' .rg-source summary');await check(rg+' .rg-source',opening);
    same('Consulta y reintento por lote',[calls(/groups\/summary$/).at(-1).body,calls(/groups\/retry$/).at(-1).body,confirm().length],[{batchId:'b2'},{batchId:'b2'},1]);
    await shot('entregas');await click(step('close'));await count(rg,0);await see(act('rgHistory'));
  });
  await test(108,'Localizó las entregas de Despeje por fecha y retomó por separado un borrador anterior de E2 sin reasignar recursos.',async()=>{
    await click(act('rgHistory'));await check(rg,'Despeje');await check(rg,'2 de 2 entregas');await click(step('resume')+'[data-id=b2]');
    await check(rg,'2 de 2 entregas confirmadas');await click(step('close'));await click('#dg-detail '+act('rgOpen'));
    await check('.rg-history','Retomar borrador');await check('.rg-history','Ver entregas');await click(step('resume')+'[data-id=old]');
    await check(rg,'Borrador previo de práctica con entradas');await check(rg,'Propuesta guiada');await check(input('question'),'Si el recargo es 4, ¿cuánto cuesta cada entrada?','value');
    same('Identificadores de las dos consultas',calls(/groups\/summary$/).slice(-2).map(c=>c.body.batchId),['b2','old']);same('Una sola aprobación',confirm().length,1);
    await shot('borrador-previo');await click(rg+' header button');await count(rg,0);await see('#dg-map');
  });
  const cp='#cp-detail',form=cp+' .cp-entry:not(details)',field=n=>form+' [name='+n+']',send=form+' [data-act=cpSave]',save=()=>calls(/classroom-review$/);
  const reason='E2 sustituyó el resultado sin recibir pistas sobre el paso evaluado.',task='Dedujo el coste fijo a partir de dos tarifas.';
  await test(109,'Cambió entre casos del taller de origen y leyó la nota vigente de E2, la pregunta 3, el contraste, la práctica y la primera evidencia digital.',async()=>{
    await click('#cp-panel > summary');await select('#cp-case',0);await check('#cp-case','0','value');await select('#cp-case',1);
    await check('#cp-case option:checked','E2 · Intermedio · Despeje inicial · 3');await check(cp,'Nota vigente 2,5 / 5');await check(cp,'Contraste 2,75');
    await check(cp,'1 de 2');await check(cp,'Acierto con 1 pista');await click('.cp-history > summary');await check('.cp-history','Sustitución en línea · 75 %');
  });
  await test(110,'Las modalidades de ayuda sustantiva, duda y falta de logro impidieron asignar porcentaje. Validó la tarea autónoma con 85,25 % tras comprobar acceso permitido y fecha.',async()=>{
    await fill(field('date'),'2026-02-20');await fill(field('task'),task);
    for(const pick of ['access','substantive','uncertain','unmet','own']){
      await select(field('support'),pick);
      if(['own','access'].includes(pick))await fill(field('ratio'),'85.25');
      else{await check(field('ratio'),true,'disabled');await check(field('ratio'),'','value')}
    }
    await fill(field('reason'),reason);await click(send);same('Confirmación obligatoria',save().length,0);
    await click(field('confirmed'));await shot('validacion-aula');await click(send);await check(cp,'Equivalencia pendiente');await check(cp,'2 de 2');
    const {request,...body}=save()[0].body;same('Solicitud individual',!!request,true);
    same('Criterio, fecha y equivalencia convertida',body,{session:'old-E2',version:2,seq:8,action:'verify',reason,item:'q0',criterion:'k',task,date:'2026-02-20',support:'own',ratio:8525,confirmed:true});
  });
  await test(111,'Verificó el contraste y la evidencia del aula antes de autorizar la publicación del mínimo de 3. La solicitud incluyó el motivo de la decisión.',async()=>{
    await check(cp,'Contraste 3,25');await check(cp,'Publicar la nota mínima de 3');await click('.cp-history > summary');await check('.cp-history','85,25 %');
    await check('.cp-history',task);const approval='El criterio quedó verificado en dos tareas equivalentes.';
    await fill(field('reason'),approval);await click(field('confirmed'));await shot('equivalencia');await click(send);await check(cp,'Recuperación aplicada');
    await check(cp,'Nota vigente 3 / 5');const cmd=save()[1].body;same('Decisión y revisión',[cmd.action,cmd.reason,cmd.seq,cmd.session],['approve',approval,9,'old-E2']);
  });
  await test(112,'Exigió confirmar la reversión de E2, volvió a 2,5 y conservó las dos evidencias de aprendizaje.',async()=>{
    await click(cp+' > details:not(.cp-history) > summary');await check(form,'Volver a la nota de 2,5');
    const revoke='Rectificación del ensayo para comprobar la nota de partida.';await fill(field('reason'),revoke);
    await click(send);same('No revierte sin confirmación',save().length,2);await click(field('confirmed'));await shot('rectificacion');await click(send);
    await check(cp,'Se revirtió el cambio de nota');await check(cp,'Nota vigente 2,5 / 5');await click('.cp-history > summary');await check('.cp-history',task);
    await check('.cp-history','Evidencias del criterio (2)');const cmd=save()[2].body;
    same('Decisión y secuencia',[cmd.action,cmd.reason,cmd.seq,cmd.session],['reverse',revoke,10,'old-E2']);
  });
}
module.exports={run,fixture};
