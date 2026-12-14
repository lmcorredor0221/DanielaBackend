import {authoringBudgetHash} from './execution-budget.js';

const EDITABLE_QUESTION_FIELDS=new Set(['question','scenario','expectedSolution','explanation','hints','supportPlan']);
const defaultHintStrategies=['GUIDED_QUESTION','BREAKDOWN','REFLECTION'];

export function applyManualQuestionArtifactEdit(source:any,fields:Record<string,any>){
  if(!source||source.kind!=='QUESTION'||!source.artifact?.item||!fields||typeof fields!=='object'||Array.isArray(fields))
    throw Object.assign(new Error('Solo se puede editar una pregunta conservada.'),{status:422,code:'AUTHORING_MANUAL_ARTIFACT_SCOPE'});
  const keys=Object.keys(fields);
  if(!keys.length||keys.some(key=>!EDITABLE_QUESTION_FIELDS.has(key)))
    throw Object.assign(new Error('La edición incluye campos fuera del alcance de la pregunta.'),{status:422,code:'AUTHORING_MANUAL_ARTIFACT_SCOPE'});
  const artifact=structuredClone(source.artifact),item=structuredClone(artifact.item);
  for(const key of keys){
    const next=structuredClone(fields[key]);
    if(key==='supportPlan'){
      if(!next||typeof next!=='object'||Array.isArray(next))
        throw Object.assign(new Error('El apoyo debe quedar como una estructura editable explícita.'),{status:422,code:'AUTHORING_MANUAL_ARTIFACT_SUPPORT_INVALID'});
      next.reviewed=false;item.supportPlan=next;item.supportPlanMode='CUSTOM';
      if(item.assessmentSpec&&typeof item.assessmentSpec==='object'){delete item.assessmentSpec.supportPlan;delete item.assessmentSpec.supportPlanMode;}
    }else if(key==='hints'){
      if(!Array.isArray(next)||next.length>3||next.some((text:any)=>typeof text!=='string'||text.trim().length<12||text.length>1200))
        throw Object.assign(new Error('Las pistas editables deben ser entre cero y tres textos completos.'),{status:422,code:'AUTHORING_MANUAL_ARTIFACT_HINTS_INVALID'});
      item.hints=next;
      if(item.assessmentSpec&&typeof item.assessmentSpec==='object'){
        const prior=Array.isArray(item.assessmentSpec.supportHints)?item.assessmentSpec.supportHints:[];
        item.assessmentSpec.supportHints=next.map((text:string,index:number)=>({
          id:prior[index]?.id||`authored_hint_${index+1}`,level:index+1,strategy:prior[index]?.strategy||defaultHintStrategies[index],
          ...(Array.isArray(prior[index]?.targetComponentIds)?{targetComponentIds:structuredClone(prior[index].targetComponentIds)}:{}),
          text:String(text).trim(),status:'DRAFT'
        }));
      }
    }else item[key]=next;
  }
  if(keys.includes('question'))for(const alias of ['q','prompt'])if(Object.hasOwn(item,alias))item[alias]=item.question;
  if(keys.some(key=>['question','scenario','expectedSolution','supportPlan'].includes(key)))delete item.mathVerification;
  if(keys.some(key=>['question','scenario','expectedSolution'].includes(key))){
    for(const key of ['expectedAnswerRegexes','expect'])delete item[key];
    if(keys.includes('expectedSolution')&&Object.hasOwn(item,'sampleAnswer'))item.sampleAnswer=item.expectedSolution;
    else if(keys.includes('question')||keys.includes('scenario'))delete item.sampleAnswer;
  }
  artifact.item=item;
  for(const key of keys)artifact[key]=structuredClone(item[key]);
  artifact.removedFromActiveDraft=false;
  const changedFields=keys.filter(key=>authoringBudgetHash(source.artifact.item[key]??null)!==authoringBudgetHash(item[key]??null)).sort();
  if(!changedFields.length&&!source.artifact.removedFromActiveDraft)
    throw Object.assign(new Error('No hay cambios nuevos que guardar.'),{status:422,code:'AUTHORING_MANUAL_ARTIFACT_NO_CHANGE'});
  return {artifact,changedFields,artifactHash:authoringBudgetHash(artifact)};
}

export function removeManualQuestionArtifact(source:any){
  if(!source||source.kind!=='QUESTION'||!source.artifact?.item)
    throw Object.assign(new Error('Solo se puede retirar una pregunta conservada.'),{status:422,code:'AUTHORING_MANUAL_ARTIFACT_SCOPE'});
  if(source.artifact.removedFromActiveDraft)
    throw Object.assign(new Error('La pregunta ya está retirada de la propuesta activa.'),{status:409,code:'AUTHORING_MANUAL_ARTIFACT_ALREADY_REMOVED'});
  const artifact={...structuredClone(source.artifact),removedFromActiveDraft:true};
  return {artifact,changedFields:['question'],artifactHash:authoringBudgetHash(artifact)};
}
