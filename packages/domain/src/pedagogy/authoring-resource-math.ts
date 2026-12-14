import {graphIssues} from './graph-coherence.js';
import {createHash} from 'node:crypto';
import {ItemSupportPlanSchema,MathNumericAcceptanceSchema,resolveItemSupportPlan,type MathVerificationSpec} from '@plataforma/contracts';
import {MathEvaluatorEngine as MathEngine,type MathVerificationResult} from '../assessment/math-evaluator.js';
import {canonicalAuthoringJson} from './authoring-draft.js';

type Source={path:string;text:string};
type Formula=Source&{name:string;variable:string;derivative:boolean;expression:string;chain:string;quote:string};
type Table={path:string;columns:string[];values:string[][];quotes?:string[]};
export type AuthoringMathCheck={kind:string;path:string;quote:string;expression:string;expectedExpression:string;result:MathVerificationResult;
  sources:{path:string;quote:string}[];expectedValue?:number|null;observedValue?:number|null;derivativeValue?:number|null};
export interface AuthoringResourceMathAudit {
  version:1;sourceHash:string;status:'NOT_APPLICABLE'|'VERIFIED'|'INCONSISTENT'|'REVIEW_REQUIRED';humanReviewed:false;
  checks:AuthoringMathCheck[];pending:{path:string;quote:string;reason:string}[];
  normalization:{method:'RULES';llmCalls:0;inputTokens:0;outputTokens:0;costUsd:0};
  trace:{engineVersion:string;events:any[];truncated:boolean;droppedEvents:number};
}

// Only capture explicit local assertions. This is a bounded lexical reader, not a new algebra engine.
function readMath(text:string,start:number,variable:string):{expression:string;end:number}{
  let end=start,depth=0;
  while(end<text.length&&end-start<2000){
    const tail=text.slice(end),space=tail.match(/^\s+/);if(space){if(/[\r\n]/.test(space[0]))break;end+=space[0].length;continue;}
    const number=tail.match(/^\d+(?:[.,]\d+)?(?:[eE][+-]?\d+)?/);if(number){end+=number[0].length;continue;}
    const word=tail.match(/^[a-zA-Z_]+/);if(word){if(![variable,'sin','cos','tan','sqrt','abs','log','ln','exp','pi'].includes(word[0]))break;end+=word[0].length;continue;}
    const c=text[end];if(c==='('){depth++;end++;continue;}if(c===')'){if(!depth)break;depth--;end++;continue;}
    if('+-−*/×·÷^²³'.includes(c)){end++;continue;}break;
  }
  return {expression:text.slice(start,end).trim(),end};
}
const normalize=(expression:string,variable:string)=>MathEngine.normalizeExpression(expression.replaceAll('·','*')).replace(new RegExp(`\\b${variable}\\b`,'g'),'x');
const at=(expression:string,value:string)=>expression.replace(/\bx\b/g,`(${MathEngine.normalizeExpression(value)})`);
const approximate=(expression:string)=>{const v=MathEngine.evaluateNumeric(expression);return v==null?null:Number(v.toPrecision(14));};

/** Audit declared mathematical data only. No I/O, topic rules, inferred formulas or approval. */
export function auditAuthoringResourceMath({item,phase={},path='item'}:{item:any;phase?:any;path?:string}):AuthoringResourceMathAudit {
  const resource:any=resolveItemSupportPlan(phase,item);
  const sources:Source[]=['question','scenario','expectedSolution'].map(key=>({path:`${path}.${key}`,text:String(item[key]??(key==='expectedSolution'?item.sampleAnswer:'')??'')}));
  sources.push(...['title','content'].map(key=>({path:`${path}.supportPlan.${key}`,text:String(resource?.[key]||'')})));
  const report:AuthoringResourceMathAudit={version:1,sourceHash:createHash('sha256').update(canonicalAuthoringJson(JSON.parse(JSON.stringify({sources,resource:resource??null})))).digest('hex'),
    status:'NOT_APPLICABLE',humanReviewed:false,checks:[],pending:[],normalization:{method:'RULES',llmCalls:0,inputTokens:0,outputTokens:0,costUsd:0},
    trace:{engineVersion:'math-evaluator-rational-1',events:[],truncated:false,droppedEvents:0}};
  if(resource?.type==='FUNCTION_GRAPH'){
    report.sourceHash=createHash('sha256').update(canonicalAuthoringJson(JSON.parse(JSON.stringify({
      version:'function-graph-2',sources,resource,itemId:item.id,hints:item.hints,language:item.language,criteria:item.curriculum?.criterionIds,
      assessment:item.assessmentSpec,requirements:item.activityPlan?.componentRequirements
    })))).digest('hex');
    const issues=graphIssues(item,resource.graph,resource);
    report.trace.engineVersion='function-graph-2';
    for(const issue of issues)report.pending.push({path:path+'.supportPlan.graph'+(issue.panel?'.panels['+(issue.panel==='A'?0:1)+']':''),quote:issue.panel,reason:issue.reason});
    report.status=issues.some(row=>!row.uncertain)?'INCONSISTENT':issues.length?'REVIEW_REQUIRED':'VERIFIED';
    report.trace.events.push({kind:'GRAPH_BINDING',panels:resource.graph.panels.map((p:any)=>p.id),status:report.status});
    return report;
  }
  if(resource?.type!=='TABLE'||!resource.values?.length)return report;
  if(!resource.columns.some((c:string)=>/[A-Za-z]\s*['′]?\s*\(/.test(c)))return report;
  const pending=(source:{path:string;quote?:string;text?:string},reason:string)=>report.pending.push({path:source.path,quote:String(source.quote??source.text??'').slice(0,600),reason});
  if(!ItemSupportPlanSchema.safeParse(resource).success){pending({path:path+'.supportPlan'},'RESOURCE_SCHEMA_INVALID');report.status='REVIEW_REQUIRED';return report;}
  if(sources.some(s=>s.text.length>8000)){pending({path},'SOURCE_LENGTH_LIMIT');report.status='REVIEW_REQUIRED';return report;}
  const acceptance=resource.numericAcceptance?MathNumericAcceptanceSchema.parse(resource.numericAcceptance):undefined;
  let traceBytes=0;
  const check=(kind:string,source:{path:string;quote:string},expression:string,spec:MathVerificationSpec,refs:{path:string;quote:string}[],extra:any={})=>{
    if(report.checks.length>=96){pending(source,'CHECK_LIMIT');return;}
    const result=MathEngine.verifyResponse(expression,spec,{record(event){const entry={check:report.checks.length,...event},bytes=JSON.stringify(entry).length;
      if(report.trace.events.length>=256||traceBytes+bytes>100000){report.trace.truncated=true;report.trace.droppedEvents++;return;}
      traceBytes+=bytes;report.trace.events.push(entry);}});
    report.checks.push({kind,path:source.path,quote:source.quote,expression,expectedExpression:spec.expectedExpression,result,sources:refs,...extra});
    if(result.status==='UNVERIFIABLE')pending(source,result.reasons.join(',')||'OUTSIDE_SUPPORTED_DOMAIN');
  };
  const definitions:Formula[]=[],points:Formula[]=[];
  for(const source of sources){
    const pattern=/\b([A-Za-z][A-Za-z0-9_]{0,15})(['′]?)\(\s*([A-Za-z]|[+-]?\d+(?:[.,]\d+)?)\s*\)\s*=\s*/g;
    for(const match of source.text.matchAll(pattern)){
      if(definitions.length+points.length>=48){pending(source,'ASSERTION_LIMIT');break;}
      const variable=/^[A-Za-z]$/.test(match[3])?match[3]:'x',start=match.index!+match[0].length;
      const read=readMath(source.text,start,variable);let end=read.end,chain=read.expression;
      for(let n=0;n<6&&source.text[end]==='=';n++){const next=readMath(source.text,end+1,variable);if(!next.expression)break;chain+='='+next.expression;end=next.end;}
      const quote=source.text.slice(match.index,end).trim();
      if(['sin','cos','tan','sqrt','abs','log','ln','exp'].includes(match[1])){pending({path:source.path,quote},'FUNCTION_EQUATION_NOT_DEFINITION');continue;}
      if(/^\s*(?:[<>≤≥]|(?:si|cuando)\b|para\s+[A-Za-z]\s*[<>≤≥])/i.test(source.text.slice(end))){pending({path:source.path,quote},'CONDITIONAL_FORMULA_NOT_SUPPORTED');continue;}
      if(!read.expression||/\b(?:no|incorrect[oa]|err[oó]ne[oa])\s+(?:es\s+)?$/i.test(source.text.slice(Math.max(0,match.index!-35),match.index))){pending({path:source.path,quote},'ASSERTION_AMBIGUOUS');continue;}
      const value={...source,name:match[1],variable:match[3],derivative:!!match[2],expression:normalize(read.expression,variable),chain:normalize(chain,variable),quote};
      (/^[A-Za-z]$/.test(match[3])?definitions:points).push(value);
    }
  }
  const definitionsFor=(name:string,derivative=false)=>definitions.filter(f=>f.name===name&&f.derivative===derivative);
  const refs=(rows:Formula[])=>rows.map(f=>({path:f.path,quote:f.quote}));
  const used=new Set<string>();
  const tables:Table[]=[{path:path+'.supportPlan.values',columns:resource.columns,values:resource.values}];
  for(const source of sources){
    const lines=source.text.split(/\r?\n/);
    for(let i=0;i<lines.length-2;i++)if(/^\s*\|.*\|\s*$/.test(lines[i])&&/^\s*\|[\s:|\-]+\|\s*$/.test(lines[i+1])){
      const cells=(line:string)=>line.trim().slice(1,-1).split('|').map(c=>c.trim()),values:string[][]=[],quotes:string[]=[];
      const columns=cells(lines[i]);for(let j=i+2;j<lines.length&&/^\s*\|.*\|\s*$/.test(lines[j])&&values.length<8;j++){values.push(cells(lines[j]));quotes.push(lines[j]);}
      if(tables.length>=8){pending(source,'TABLE_LIMIT');break;}tables.push({path:source.path,columns,values,quotes});
    }
  }
  for(const table of tables)for(const [ci,column] of table.columns.entries()){
    const header=column.trim().match(/^([A-Za-z][A-Za-z0-9_]{0,15})(['′]?)\(\s*([A-Za-z])\s*\)$/);
    if(!header){if(/[A-Za-z]\s*\(/.test(column))pending({path:table.path,quote:column},'COLUMN_NOT_SUPPORTED');continue;}
    const [,name,prime,variable]=header,xi=table.columns.findIndex(c=>c.trim()===variable),formulas=definitionsFor(name,!!prime);
    if(xi<0||!formulas.length){pending({path:table.path,quote:column},'EXPLICIT_FORMULA_OR_INPUT_COLUMN_MISSING');continue;}
    const formula=formulas[0],key=name+prime;used.add(key);
    if(formulas.some(f=>f.variable!==variable)){pending({path:table.path,quote:column},'VARIABLE_BINDING_AMBIGUOUS');continue;}
    const columnAcceptance=acceptance&&resource.columns.some((c:string)=>c.replace(/\s+/g,'')===column.replace(/\s+/g,''))?acceptance:undefined;
    for(const [ri,row] of table.values.entries()){
      const source={path:table.quotes?table.path:`${table.path}[${ri}][${ci}]`,quote:table.quotes?.[ri]??String(row[ci]??'')};
      if(row.length!==table.columns.length||approximate(row[xi])==null){pending(source,'INPUT_NOT_SCALAR');continue;}
      const expected=at(formula.expression,row[xi]);
      check('TABLE_CELL',source,row[ci],{kind:'NUMERIC',expectedExpression:expected,...(columnAcceptance?{numericAcceptance:columnAcceptance}:{})},refs(formulas),
        {expectedValue:approximate(expected),observedValue:approximate(row[ci])});
    }
  }
  for(const key of used){
    const name=key.replace(/[′']/g,''),formulas=definitionsFor(name,key!==name),first=formulas[0];
    for(const definition of formulas)check('FORMULA',definition,definition.chain,{kind:'EXPRESSION',expectedExpression:first.expression},refs([first]));
    for(const derivative of definitionsFor(name,true))check('DERIVATIVE',derivative,derivative.chain,
      {kind:'DERIVATIVE',expectedExpression:derivative.expression,sourceExpression:definitionsFor(name)[0]?.expression||''},refs(definitionsFor(name)));
    for(const point of points.filter(p=>p.name===name)){
      const formula=definitionsFor(name,point.derivative)[0];if(!formula){pending(point,'POINT_FORMULA_MISSING');continue;}
      const expected=at(formula.expression,point.variable);
      check('POINT_CLAIM',point,point.chain,{kind:'NUMERIC',expectedExpression:expected},refs([formula]),{expectedValue:approximate(expected),observedValue:approximate(point.expression)});
      if(!point.derivative)continue;
      if(acceptance){pending(point,'SECANT_ROUNDING_PROPAGATION_REQUIRES_REVIEW');continue;}
      const table=tables[0],xi=table.columns.findIndex(c=>c.trim()===formula.variable),yi=table.columns.findIndex(c=>c.replace(/\s+/g,'')===`${name}(${formula.variable})`),base=definitionsFor(name)[0];
      if(xi<0||yi<0||!base)continue;
      const center=approximate(point.variable);if(center==null)continue;
      const rows=table.values.map(r=>({x:approximate(r[xi]),raw:r})).filter(r=>r.x!=null).sort((a,b)=>a.x!-b.x!);
      const left=rows.filter(r=>r.x!<center).at(-1),right=rows.find(r=>r.x!>center);if(!left||!right)continue;
      const denominator=`((${right.raw[xi]})-(${left.raw[xi]}))`,observed=`((${right.raw[yi]})-(${left.raw[yi]}))/${denominator}`;
      const expectedSlope=`((${at(base.expression,right.raw[xi])})-(${at(base.expression,left.raw[xi])}))/${denominator}`;
      check('REFERENCE_SECANT',point,observed,{kind:'NUMERIC',expectedExpression:expectedSlope},[...refs([base,formula]),{path:table.path,quote:JSON.stringify([left.raw,right.raw])}],
        {observedValue:approximate(observed),expectedValue:approximate(expectedSlope),derivativeValue:approximate(expected)});
    }
  }
  if(!report.checks.length&&!report.pending.length)pending({path:path+'.supportPlan'},'NO_VERIFIABLE_BINDING');
  report.status=report.checks.some(c=>c.result.status==='INCONSISTENT')?'INCONSISTENT':report.pending.length?'REVIEW_REQUIRED':'VERIFIED';
  return report;
}

/** Exact failures and explicit coverage gaps remain acceptance findings, never student grades. */
export function authoringResourceMathFindings(report:AuthoringResourceMathAudit){
  return [
    ...report.checks.filter(c=>c.result.status==='INCONSISTENT').map(check=>({severity:'ERROR' as const,code:'AUTHORING_RESOURCE_NUMERIC_INCONSISTENT',path:check.path,
      message:check.kind==='REFERENCE_SECANT'
        ?`La tabla produce una pendiente ${check.observedValue}, pero la función declarada produce ${check.expectedValue} en ese intervalo; la referencia evalúa la derivada en ${check.derivativeValue}. Revisa los datos y la verificación privada.`
        :`La afirmación «${check.expression}» no coincide con «${check.expectedExpression}» según el motor matemático.`,
      action:'Corregir los datos y sus referencias conservando la consigna; solicitar revisión si la discrepancia es intencional.',numericEvidence:check})),
    ...report.pending.map(gap=>({severity:'ERROR' as const,code:report.trace.engineVersion==='function-graph-2'?(report.status==='INCONSISTENT'?'AUTHORING_GRAPH_CONFLICT':'AUTHORING_GRAPH_UNCERTAIN'):'AUTHORING_RESOURCE_NUMERIC_REVIEW_REQUIRED',path:gap.path,
      message:`No se pudo comprobar este dato matemático con seguridad: ${gap.reason}. No está matemáticamente verificado.`,
      action:'Precisar fórmula, variable, datos y precisión o solicitar revisión explícita.',numericEvidence:gap}))
  ];
}
