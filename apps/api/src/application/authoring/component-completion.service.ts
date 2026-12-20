import crypto from 'node:crypto';
import {graphInputs,FunctionGraphSchema,authoringComponentInventory,authoringQuestionItemIssues,resolveRawItemSupportPlan,type AuthoringQuestionItemContract} from '@plataforma/contracts';
import {canonicalAuthoringJson} from '@plataforma/domain';

const hash=(value:any)=>crypto.createHash('sha256').update(canonicalAuthoringJson(JSON.parse(JSON.stringify(value)))).digest('hex');
const fail=(code:string,message:string,extra:any={})=>Object.assign(new Error(message),{code,stage:'QUESTION_ITEM',...extra});
export type ManuallyRegenerableAuthoringComponent='SCENARIO'|'REFERENCE'|'HINTS'|'RESOURCE'|'EXPLANATION';
const fieldsByComponent:Record<string,string>={QUESTION:'question',SCENARIO:'scenario',REFERENCE:'expectedSolution',GUIDANCE:'scenario',HINTS:'hints',RESOURCE:'supportPlan',EXPLANATION:'explanation'};
const manuallyRegenerableComponents=new Set<ManuallyRegenerableAuthoringComponent>(['SCENARIO','REFERENCE','HINTS','RESOURCE','EXPLANATION']);

/** Completes only the active model-authored item; never receives or rewrites the whole draft. */
export async function completeAuthoringComponents(input:{language?:unknown;item:any;activity:any;phase?:any;path?:string;contract:AuthoringQuestionItemContract;maxActions:number;maxFormatActions?:number;
  requestedComponent?:{component:ManuallyRegenerableAuthoringComponent;reason:string;sequence:number};
  run:(contract:any,item:any)=>Promise<any>;persist:(snapshot:any)=>Promise<void>}){
  if(!Number.isInteger(input.maxActions)||input.maxActions<0||input.maxActions>3)
    throw fail('AUTHORING_ACTION_BUDGET_INVALID','El límite de completado debe ser un entero entre cero y tres.');
  const maxFormatActions=input.maxFormatActions??1;
  if(!Number.isInteger(maxFormatActions)||maxFormatActions<0||maxFormatActions>1)
    throw fail('AUTHORING_ACTION_BUDGET_INVALID','El límite de formato debe ser cero o uno.');
  let item=structuredClone(input.item);
  // These are newly generated fields, never evidence of a teacher's review.
  if(item.supportPlan?.reviewed===true)item.supportPlan.reviewed=false;
  const actions:any[]=[],seen=new Set<string>([hash(item)]);
  const inspect=(value:any)=>authoringComponentInventory({language:input.language,activity:input.activity,item:{...value,id:value.id??input.contract.target.itemId},phase:input.phase,stage:'QUESTION_ITEM',path:input.path});
  const snapshot=async(rows:any[],errorCode?:string)=>input.persist({version:1,item:structuredClone(item),sourceHash:hash(item),rows,actions:structuredClone(actions),...(errorCode?{errorCode}:{})});
  const prohibited=authoringQuestionItemIssues(item,input.contract).filter(issue=>!['AUTHORING_QUESTION_ITEM_FIELD_REQUIRED','AUTHORING_QUESTION_ITEM_HINTS_INVALID'].includes(issue.code));
  if(prohibited.length)throw fail('AUTHORING_QUESTION_ITEM_CONTRACT_INVALID','La respuesta intentó cambiar la identidad o el alcance de la pregunta.',{issues:prohibited});
  const diagnostics=(rows:any[])=>rows.map(({key,component,path,code,action,failureKind,validationErrors})=>({key,component,path,code,action,failureKind,validationErrors}));
  let contentActions=0,formatActions=0;
  const dispatch=async(current:any,issues:any[],budgetKind:'REPAIR'|'FORMAT')=>{
    const rows=inspect(item);
    const fields=[...new Set(issues.map(row=>fieldsByComponent[row.component]))];
    if(fields.some(field=>!field))throw fail('AUTHORING_COMPONENT_ACTION_UNSUPPORTED','El faltante requiere su etapa de evaluación específica.',{issues});
    const panelCount=fields.includes('supportPlan')?graphInputs(current):0;
    const obligations=structuredClone(input.contract.components);
    if(panelCount&&obligations&&(!obligations.resource.required||obligations.resource.type==='ANY'))
      obligations.resource={required:true,type:'FUNCTION_GRAPH',role:'TASK_DATA'};
    const contract={version:1,target:input.contract.target,action:budgetKind==='FORMAT'?'REPAIR_FORMAT':input.requestedComponent?'REGENERATE_COMPONENT':contentActions>1?'REGENERATE_COMPONENT':issues.some(row=>row.state==='BLOCKED')?'REPAIR_EXISTING':'GENERATE_MISSING',
      attempt:actions.length+1,budgetKind,fields,obligations,...(panelCount?{requiredGraphPanels:panelCount}:{}),issues:diagnostics(issues),inputHash:hash(current)};
    if(input.requestedComponent)Object.assign(contract,{component:input.requestedComponent.component,reason:input.requestedComponent.reason,sequence:input.requestedComponent.sequence});
    const actionRecord:any={...contract,beforeHash:hash(current),state:'REQUESTED'};
    actions.push(actionRecord);await snapshot(rows);
    let response:any;
    try{response=await input.run(contract,structuredClone(current))}catch(error:any){
      Object.assign(actionRecord,{state:'FAILED',accepted:false,errorCode:error.code||'AUTHORING_COMPONENT_DISPATCH_FAILED'});
      try{await snapshot(rows,actionRecord.errorCode)}catch{/* A fenced worker cannot overwrite its successor's checkpoint. */}
      throw error;
    }
    const keys=response&&typeof response==='object'&&!Array.isArray(response)?Object.keys(response):[];
    if(!keys.length||keys.some(key=>!fields.includes(key))||fields.some(key=>!Object.hasOwn(response,key))){
      Object.assign(actionRecord,{state:'REJECTED',accepted:false,errorCode:'AUTHORING_COMPONENT_SCOPE_VIOLATION',responseHash:hash(response??null)});
      await snapshot(rows,actionRecord.errorCode);
      throw fail('AUTHORING_COMPONENT_SCOPE_VIOLATION','El completado debe devolver exclusivamente todos los campos autorizados.',{issues,allowedFields:fields});
    }
    if(budgetKind==='FORMAT'&&fields.includes('supportPlan')&&
      hash((resolveRawItemSupportPlan(input.phase,current) as any)?.numericAcceptance??null)!==hash(response.supportPlan?.numericAcceptance??null)){
      Object.assign(actionRecord,{state:'REJECTED',accepted:false,errorCode:'AUTHORING_COMPONENT_SCOPE_VIOLATION',responseHash:hash(response)});
      await snapshot(rows,actionRecord.errorCode);
      throw fail('AUTHORING_COMPONENT_SCOPE_VIOLATION','Una reparación de formato no puede añadir ni cambiar la tolerancia numérica del recurso.',{issues,allowedFields:fields});
    }
    const next={...structuredClone(current),...structuredClone(response)};
    // Completing B must not re-author the already validated A. Explicit regeneration can replace both.
    if(panelCount===2&&!input.requestedComponent&&next.supportPlan?.type==='FUNCTION_GRAPH'&&next.supportPlan.graph?.panels?.length===2){
      const previous=FunctionGraphSchema.safeParse((resolveRawItemSupportPlan(input.phase,current) as any)?.graph);
      if(previous.success&&previous.data.panels.length===1&&Array.isArray(next.supportPlan.graph.panels))
        next.supportPlan.graph.panels[0]=previous.data.panels[0];
    }
    if(fields.includes('supportPlan')&&next.supportPlan?.reviewed===true)next.supportPlan.reviewed=false;
    // A local material replaces only this item's inheritance; shared resources stay untouched.
    if(fields.includes('supportPlan')){next.supportPlanMode='CUSTOM';if(next.assessmentSpec){delete next.assessmentSpec.supportPlanMode;delete next.assessmentSpec.supportPlan;}}
    if(fields.includes('question'))for(const alias of ['q','prompt'])if(Object.hasOwn(current,alias))next[alias]=next.question;
    if(fields.includes('expectedSolution')){
      if(Object.hasOwn(current,'sampleAnswer'))next.sampleAnswer=next.expectedSolution;
      // Machine-generated answer matchers are derived, not authority for a newly completed reference.
      for(const key of ['expectedAnswerRegexes','expect','mathVerification'])delete next[key];
    }
    return {next,actionRecord};
  };
  const repairFormat=async(value:any,onlyComponent?:string)=>{
    const issues=inspect(value).filter(row=>row.failureKind==='FORMAT'&&(!onlyComponent||row.component===onlyComponent));
    if(!issues.length)return value;
    if(formatActions>=maxFormatActions)throw fail('AUTHORING_ACTION_BUDGET_EXHAUSTED','Se agotó el presupuesto de formato de esta pregunta.',{issues,actions});
    formatActions++;
    const {next,actionRecord}=await dispatch(value,issues,'FORMAT');
    const remaining=inspect(next).filter(row=>issues.some(issue=>issue.key===row.key)&&row.code);
    const errorCode=remaining.length?'AUTHORING_COMPONENT_FORMAT_INVALID':undefined;
    Object.assign(actionRecord,{afterHash:hash(next),state:errorCode?'REJECTED':'ACCEPTED',remaining:diagnostics(remaining),accepted:!errorCode,...(errorCode?{errorCode}:{})});
    if(errorCode){await snapshot(inspect(item),errorCode);throw fail(errorCode,'El recurso continúa incompatible tras la reparación de formato. Se conservó el último estado.',{issues:remaining,actions});}
    return next;
  };
  if(input.requestedComponent){
    const {component,reason,sequence}=input.requestedComponent,field=fieldsByComponent[component];
    if(!manuallyRegenerableComponents.has(component)||!field||!Number.isInteger(sequence)||sequence<1||!reason.trim())
      throw fail('AUTHORING_COMPONENT_REGENERATION_INVALID','El destino, motivo o secuencia del componente no es válido.');
    const targetRow=inspect(item).find(row=>row.component===component);
    if(!targetRow||!targetRow.required)throw fail('AUTHORING_COMPONENT_REGENERATION_NOT_REQUIRED','Ese componente no forma parte de los requisitos vigentes de la pregunta.',{component});
    if(contentActions>=input.maxActions)throw fail('AUTHORING_COMPONENT_REPAIR_EXHAUSTED','No hay presupuesto de reparación restante para regenerar este componente.',{component,actions});
    contentActions++;
    const forcedIssue={...targetRow,code:targetRow.code||'MANUAL_COMPONENT_REGENERATION_REQUESTED',state:targetRow.state==='MISSING'?'MISSING':'BLOCKED',
      action:targetRow.state==='MISSING'?'GENERATE_MISSING':'REPAIR_EXISTING'};
    const beforeFieldHash=hash({value:item[field]??null});
    const dispatched=await dispatch(item,[forcedIssue],'REPAIR');
    const next=await repairFormat(dispatched.next,component);
    const afterFieldHash=hash({value:next[field]??null});
    const remaining=inspect(next).filter(row=>row.component===component&&row.code);
    const errorCode=beforeFieldHash===afterFieldHash?'AUTHORING_COMPONENT_REPAIR_NO_PROGRESS':remaining.length?'AUTHORING_COMPONENT_FORMAT_INVALID':undefined;
    const actionRecord=dispatched.actionRecord;
    Object.assign(actionRecord,{component,field,beforeFieldHash,afterFieldHash,beforeHash:hash(item),afterHash:hash(next),state:errorCode?'REJECTED':'ACCEPTED',
      remaining:diagnostics(remaining),accepted:!errorCode,...(errorCode?{errorCode}:{})});
    const nextRows=inspect(next);
    if(errorCode){await snapshot(inspect(item),errorCode);throw fail(errorCode,'La regeneración no produjo un componente válido; se conservó el último estado.',{component,issues:remaining,actions});}
    item=next;await snapshot(nextRows);
    return {item,actions,repaired:true};
  }
  for(;;){
    const rows=inspect(item),issues=rows.filter(row=>row.code);
    await snapshot(rows);
    if(!issues.length)return {item,actions,repaired:actions.length>0};
    if(issues.some(row=>row.failureKind==='FORMAT')){item=await repairFormat(item);seen.add(hash(item));continue;}
    if(contentActions>=input.maxActions)throw fail('AUTHORING_COMPONENT_REPAIR_EXHAUSTED','Se agotó el límite de acciones de completado de esta pregunta.',{issues,actions});
    contentActions++;
    const dispatched=await dispatch(item,issues,'REPAIR');
    let next:any;
    try{next=await repairFormat(dispatched.next)}catch(error:any){
      Object.assign(dispatched.actionRecord,{afterHash:hash(dispatched.next),state:'REJECTED',accepted:false,errorCode:error.code});
      await snapshot(rows,error.code);throw error;
    }
    const actionRecord=dispatched.actionRecord;
    const nextRows=inspect(next),remaining=nextRows.filter(row=>row.code),beforeHash=hash(item),afterHash=hash(next);
    const previousDefects=new Set(issues.map(row=>row.key+':'+row.code));
    const regressed=remaining.filter(row=>!previousDefects.has(row.key+':'+row.code));
    const noProgress=afterHash===beforeHash||remaining.length>=issues.length;
    const errorCode=seen.has(afterHash)&&afterHash!==beforeHash||regressed.length?'AUTHORING_COMPONENT_REPAIR_REGRESSION':noProgress?'AUTHORING_COMPONENT_REPAIR_NO_PROGRESS':undefined;
    Object.assign(actionRecord,{beforeHash,afterHash,state:errorCode?'REJECTED':'ACCEPTED',remaining:diagnostics(remaining),accepted:!errorCode,...(errorCode?{errorCode}:{})});
    // Preserve the last valid state and rejected output hash, not an invalid partial candidate.
    if(errorCode){await snapshot(rows,errorCode);throw fail(errorCode,'El completado no resolvió faltantes o introdujo una regresión. Se conservó el último estado.',{issues:remaining,actions});}
    item=next;seen.add(afterHash);
  }
}
