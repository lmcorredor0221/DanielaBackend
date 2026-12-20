import { ValidationError } from '../errors.js';
import { normalizeWorkshopConfig } from './workshop-config.js';
import type { WorkshopCreationMode, EvaluationMode } from '@plataforma/contracts';
import { isWorkshopLanguage } from '@plataforma/contracts';

export interface DraftPublication {
  targetSectionIds?:string[];
  recipientStudentIds?:string[];
  notify?:boolean;
  remediationPlanId?:string;
  recoveryBlueprint?:Record<string,any>;
  dueDate?:number;
  weight?:number;
  isGraded?:boolean;
  evalMode?:EvaluationMode;
}
export interface CanonicalDraftContent {
  title:string;
  subjectId:string;
  config:Record<string,any>;
  publication:DraftPublication;
}

/** Stable JSON for hashing in the application; arrays retain pedagogical order. */
export function canonicalAuthoringJson(value:unknown):string {
  const ancestors=new Set<object>();
  let nodes=0;
  const visit=(entry:unknown,depth:number):any=>{
    if(++nodes>100000||depth>40) throw new ValidationError('El borrador excede el tamaño o la profundidad permitidos.');
    if(entry===null||typeof entry==='string'||typeof entry==='boolean') return entry;
    if(typeof entry==='number'&&Number.isFinite(entry)) return entry;
    if(typeof entry!=='object'||entry===null) throw new ValidationError('El borrador debe contener únicamente valores JSON válidos.');
    if(ancestors.has(entry)) throw new ValidationError('El borrador no puede contener referencias circulares.');
    if(!Array.isArray(entry)&&Object.getPrototypeOf(entry)!==Object.prototype&&Object.getPrototypeOf(entry)!==null) {
      throw new ValidationError('El borrador debe contener objetos JSON simples.');
    }
    ancestors.add(entry);
    let result:any;
    if(Array.isArray(entry)) result=entry.map(item=>visit(item,depth+1));
    else {
      result=Object.create(null);
      for(const key of Object.keys(entry).sort()) {
        if(['__proto__','prototype','constructor'].includes(key)) throw new ValidationError('El borrador contiene una propiedad no permitida.');
        result[key]=visit((entry as Record<string,unknown>)[key],depth+1);
      }
    }
    ancestors.delete(entry);
    return result;
  };
  const json=JSON.stringify(visit(value,0));
  if(json.length>2000000) throw new ValidationError('El borrador excede el tamaño permitido.');
  return json;
}

function identifier(value:unknown,label:string):string {
  if(typeof value!=='string'||!value.trim()||value.length>64||value!==value.trim()) throw new ValidationError(`${label}: identificador explícito inválido.`);
  return value;
}
function identifiers(value:unknown,label:string):string[] {
  if(!Array.isArray(value)||value.length>1000) throw new ValidationError(`${label}: se requiere una lista de identificadores.`);
  const result=value.map(id=>identifier(id,label));
  if(new Set(result).size!==result.length) throw new ValidationError(`${label}: identificador duplicado.`);
  return result;
}
function record(value:unknown,label:string):Record<string,any> {
  if(!value||typeof value!=='object'||Array.isArray(value)) throw new ValidationError(`${label}: se requiere un objeto.`);
  return value as Record<string,any>;
}
/** Assign the same deterministic IDs that draft persistence will use, before derived artifacts are hashed. */
export function ensureDraftItemIds(input:unknown,schemaVersion?:unknown):Record<string,any> {
  const copied=JSON.parse(canonicalAuthoringJson(record(input,'Configuración')));
  if(copied.phases!==undefined&&!Array.isArray(copied.phases))throw new ValidationError('Las fases deben ser una lista.');
  const version=schemaVersion===undefined?copied.schemaVersion:schemaVersion;
  const occupied=new Set<string>();
  for(const phase of copied.phases??[]){
    record(phase,'Fase');
    if(phase.items===undefined)phase.items=[];
    if(!Array.isArray(phase.items))throw new ValidationError('Los ítems deben ser una lista.');
    for(const item of phase.items){
      record(item,'Ítem');
      if(item.id!==undefined){
        identifier(item.id,'Ítem');
        if(occupied.has(item.id))throw new ValidationError(`Ítem duplicado: ${item.id}.`);
        occupied.add(item.id);
      }
    }
  }
  for(const [pi,phase] of (copied.phases??[]).entries())for(const [ii,item] of phase.items.entries()){
    if(item.id!==undefined)continue;
    const base=`${version===2?'draft':'legacy'}_p${pi}_i${ii}`;
    let id=base,suffix=1;
    while(occupied.has(id))id=`${base}_${++suffix}`;
    occupied.add(id);item.id=id;
  }
  return copied;
}
function publicationContent(value:unknown):DraftPublication {
  const input=record(value,'Publicación');
  const output:DraftPublication={};
  const allowed=['targetSectionIds','recipientStudentIds','notify','remediationPlanId','recoveryBlueprint','dueDate','weight','isGraded','evalMode'];
  if(Object.keys(input).some(key=>!allowed.includes(key))) throw new ValidationError('La configuración de publicación contiene campos no admitidos.');
  for(const key of ['targetSectionIds','recipientStudentIds'] as const) if(input[key]!==undefined) output[key]=identifiers(input[key],key);
  if(input.remediationPlanId!==undefined) output.remediationPlanId=identifier(input.remediationPlanId,'remediationPlanId');
  if(input.recoveryBlueprint!==undefined) output.recoveryBlueprint=JSON.parse(canonicalAuthoringJson(record(input.recoveryBlueprint,'recoveryBlueprint')));
  if(input.notify!==undefined) {
    if(typeof input.notify !== 'boolean')throw new ValidationError('La opción de avisar a estudiantes debe ser booleana.');
    output.notify=input.notify;
  }
  if(input.dueDate!==undefined) {
    if(!Number.isSafeInteger(input.dueDate)||input.dueDate<0) throw new ValidationError('El vencimiento debe expresarse como fecha válida en milisegundos.');
    output.dueDate=input.dueDate;
  }
  if(input.weight!==undefined) {
    const weight=input.weight;
    if(typeof weight!=='number'||!Number.isFinite(weight)||weight<0||weight>100||Math.abs(weight*10000-Math.round(weight*10000))>0.000001) {
      throw new ValidationError('El peso debe estar entre 0 y 100 con máximo cuatro decimales.');
    }
    output.weight=weight;
  }
  if(input.isGraded!==undefined) {
    if(typeof input.isGraded!=='boolean') throw new ValidationError('La condición calificable debe ser booleana.');
    output.isGraded=input.isGraded;
  }
  if(input.evalMode!==undefined) {
    if(!['Manual','Híbrida','Automática'].includes(input.evalMode)) throw new ValidationError('Modo de evaluación inválido.');
    output.evalMode=input.evalMode;
  }
  return output;
}

/** Incomplete drafts are legal. Publication requirements are checked separately at review. */
export function normalizeDraftContent(input:{title?:unknown;subjectId:unknown;config?:unknown;publication?:unknown;creationMode?:unknown}):CanonicalDraftContent {
  const subjectId=identifier(input.subjectId,'Asignatura');
  if(input.title!==undefined&&(typeof input.title!=='string'||input.title.length>500)) throw new ValidationError('El título debe contener hasta 500 caracteres.');
  const title=typeof input.title==='string'?input.title.trim():'';
  const copied=JSON.parse(canonicalAuthoringJson(record(input.config??{},'Configuración')));
  if(copied.language!==undefined&&copied.lang!==undefined&&copied.language!==copied.lang)
    throw new ValidationError('El idioma canónico del taller y su alias no coinciden. Actualiza el borrador antes de guardarlo.');
  copied.language=copied.language??copied.lang??'es';
  delete copied.lang;
  if(!isWorkshopLanguage(copied.language))throw new ValidationError('El idioma del taller debe ser español, inglés, francés o portugués.');
  // Only the server may populate these after resolving authorized context and review.
  delete copied.approval;delete copied.assessmentPolicySnapshot;delete copied.contextSnapshot;
  const creationMode=input.creationMode??copied.creationMode??'MANUAL';
  if(!['MANUAL','AI','DOCUMENT'].includes(creationMode as string)) throw new ValidationError('Selecciona una modalidad de creación válida.');
  copied.creationMode=creationMode as WorkshopCreationMode;
  const config=normalizeWorkshopConfig(ensureDraftItemIds(copied));
  const publication=publicationContent(input.publication??{});
  return {title,subjectId,config,publication};
}
