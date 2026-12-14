import {graphInputs, graphScene, type FunctionGraph} from '@plataforma/contracts';
import {MathEvaluatorEngine as MathEngine} from '../assessment/math-evaluator.js';

type Panel=FunctionGraph['panels'][number];
const clean=(s:string)=>s.replace(/(\(\s*-?\d+),(?=-?\d+\))/g,'$1, ').replace(/²/g,'^2').replace(/ˣ/g,'^x').replace(/[·×]/g,'*').replace(/−/g,'-')
  .replace(/(\d),(?=\d)/g,'$1.').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const near=(a:number,b:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=1e-10*Math.max(1,Math.abs(a),Math.abs(b));
const num=(s?:string)=>Number(s||0);
const coefficient=(s:string)=>s==='-'?-1:s==='+'||!s?1:Number(s);
const degree=/\b(?:degrees|grados|graus|degres)\b|°/;
const drawing=/\b(?:dibuja|traza|construye|elabora|representa|draw|plot|sketch|dessine|trace|construa|desenhe)\s+(?:\w+\s+){0,3}(?:grafic[oa]|graph(?:ique)?|curve|courbe|curva)s?\b/;
const familyWords:Record<Panel['family'],RegExp>={
 QUADRATIC:/parabol|cuadratic|quadratic|quadrat|quadrati/,LOG:/logarit|logarith/,
 SINE:/sinusoid|senoidal|trigonometr|onda periodica|sine wave/,EXPONENTIAL:/exponenc|exponenti/
};
function expressionModel(exp:string,variable:string){
  const expression=exp.replace(/\s+/g,'').replaceAll(variable,'x');
  const ex=expression.match(/^([+-]?(?:\d+(?:\.\d+)?)\*)?(\d+(?:\.\d+)?)\^(?:x|\(x([+-]\d+(?:\.\d+)?)?\))([+-]\d+(?:\.\d+)?)?$/);
  if(ex)return {family:'EXPONENTIAL' as const,parameters:{a:coefficient(ex[1]?.slice(0,-1)||''),base:num(ex[2]),h:-num(ex[3]),k:num(ex[4])}};
  const quad=expression.match(/^([+-]?(?:\d+(?:\.\d+)?)?)\*?(?:x|\(x([+-]\d+(?:\.\d+)?)?\))\^2([+-]\d+(?:\.\d+)?)?$/);
  if(quad)return {family:'QUADRATIC' as const,parameters:{a:coefficient(quad[1]),h:-num(quad[2]),k:num(quad[3])}};
  const log=expression.match(/^log_?(\d+(?:\.\d+)?)\(x\)$/);
  if(log)return {family:'LOG' as const,parameters:{base:num(log[1])}};
  const sine=expression.match(/^([+-]?(?:\d+(?:\.\d+)?)?)\*?(?:sen|sin)\(([+-]?(?:\d+(?:\.\d+)?)?)\*?x([+-]\d+(?:\.\d+)?)?\)([+-]\d+(?:\.\d+)?)?$/);
  if(sine)return {family:'SINE' as const,parameters:{a:coefficient(sine[1]),omega:coefficient(sine[2]),phi:num(sine[3]),k:num(sine[4])}};
}
function domainOf(s:string,variable:string){
 const d:NonNullable<Panel['domain']>={};
 let unknown=false;
 if(/\b[a-z]\s*(?:∈|!=|≠)|\d\s*(?:<|>|≤|≥)\s*[a-z]\b|(?:restringid\w*|restricted|limitad\w*)\s+(?:a|to)\b/.test(s))unknown=true;
 for(const m of s.matchAll(/\b([a-z])\s*(>=|<=|≥|≤|>|<)\s*(-?\d+(?:\.\d+)?)?/g)){
   if(!m[3]||m[1]!==variable||/^\s*[/+*^]/.test(s.slice(m.index!+m[0].length)))unknown=true;
   const lower=/[>≥]/.test(m[2]),key=lower?'min':'max',open=lower?'openMin':'openMax';
   if(d[key]!==undefined&&(d[key]!==num(m[3])||d[open]!==/^[<>]$/.test(m[2])))unknown=true;
   d[key]=num(m[3]);d[open]=/^[<>]$/.test(m[2]);
 }
 return {domain:Object.keys(d).length?d:undefined,unknown};
}
function definitions(text:string){
 const values=[];
 for(const m of text.matchAll(/\b(?:[a-z]\(\s*([a-z])\s*\)|y)\s*=\s*/g)){
   const tail=text.slice(m.index!+m[0].length);
   const exp=tail.split(/[,;!?。\n]|\.(?!\d)|\s+(?:para|con|si|where|for|and|y|en|avec|com|on|cuando)\s/i,1)[0].trim();
   const variable=m[1]||'x';
   values.push({exp,variable,model:expressionModel(exp,variable)});
 }
 return values;
}
function safeSource(item:any){return clean([item.question||item.q||item.prompt,item.scenario].filter(Boolean).join('\n'));}
/** Deterministic suggestion, never a guess from a topic or from a private answer. */
export function graphSuggestion(item:any){
 const text=safeSource(item),defs=definitions(text),first=defs[0];
 if(drawing.test(text))return {blocked:'La representación es el producto del estudiante. No entregues la solución.'};
 const {domain,unknown}=domainOf(text,first?.variable||'x');
 if(unknown||degree.test(text)&&/sen\(|sin\(|trigono|sine|seno/.test(text))return {blocked:'Precisa las condiciones del dominio o la unidad angular antes de representar.'};
 if(defs.some(r=>r.exp!==first.exp||r.variable!==first.variable))return {blocked:'Hay expresiones distintas. Revisa el caso y asigna cada fórmula a su panel.'};
 if(first&&!first.model)return {blocked:'Esta expresión necesita revisión o una familia todavía no admitida. No se sustituye por otra curva.'};
 const family=first?.model?.family||Object.entries(familyWords).find(([,r])=>r.test(text))?.[0];
 return {family,parameters:first?.model?.parameters,variable:first?.variable||'x',domain,required:graphInputs(item)};
}
function ordinate(p:Panel,x:number){
 const {a,h,k,base,omega,phi}=p.parameters;
 switch(p.family){
   case 'EXPONENTIAL':return a!*base!**(x-h!)+k!;
   case 'QUADRATIC':return a!*(x-h!)**2+k!;
   case 'SINE':return a!*Math.sin(omega!*x+phi!)+k!;
   case 'LOG':return Math.log(x)/Math.log(base!);
 }
}
function sameDomain(a:Panel['domain'],b:Panel['domain']){
 return a?.min===b?.min&&a?.max===b?.max&&!!a?.openMin===!!b?.openMin&&!!a?.openMax===!!b?.openMax;
}
function matches(p:Panel,def:ReturnType<typeof definitions>[number]){
 const model=def.model,v=def.variable;
 if(v!==(p.variable||'x'))return false;
 if(!model){
   if(p.family!=='QUADRATIC'||def.exp.length>120||!/^[\dxt+\-().*^ ]+$/.test(def.exp)||/\^(?!2\b)|\*\*/.test(def.exp))return undefined;
   const {a,h,k}=p.parameters;
   return MathEngine.areAlgebraicallyEquivalent(def.exp.replaceAll(v,'x'),`${a}*(x-(${h}))^2+(${k})`)||undefined;
 }
 if(model.family!==p.family)return false;
 if(model.family==='EXPONENTIAL'){
   const {a,base,h,k}=model.parameters,other=p.parameters;
   return base===other.base&&k===other.k&&near(a*base**(-h),other.a!*base**(-other.h!));
 }
 return Object.entries(model.parameters).every(([key,value])=>p.parameters[key as keyof Panel['parameters']]===value);
}

export type GraphIssue={panel:string;reason:string;uncertain:boolean};
export function graphIssues(item:any,graph:FunctionGraph,plan:any={}){
 const issues:GraphIssue[]=[];
 const add=(panel:string,reason:string,uncertain=false)=>issues.push({panel,reason,uncertain});
 const text=safeSource(item),solution=clean(String(item.expectedSolution||item.sampleAnswer||''));
 if(drawing.test(text))add('','La actividad pide construir la gráfica. Retira la curva objetivo.');
 if(graphInputs(item)>graph.panels.length)add('B','Falta el segundo panel.');
 if(graphInputs(item)&&plan.usage==='SCAFFOLD')add('','La lectura exige material visible al inicio.');
 try{graphScene(graph)}catch{add('','La escala no permite leer la curva. Reencuadra los ejes.');}
 const pair=graph.panels.length===2;
 if(graphInputs(item)===1&&pair)add('B','Revisa la segunda curva. La consigna solo identifica una gráfica.');
 if(/\b(?:racional|rational|raciona[l]|rationnelle)\b/.test(text))add('','La función racional requiere representar ramas independientes.',true);
 const defs=definitions(text);
 if(!defs.length&&/(?:\^|\b(?:sen|sin|cos|tan|log|sqrt|exp)\s*\(|[a-z]\s*\/\s*\()/.test(text))
   add('','Escribe la fórmula como f(x) = expresión y declara su dominio.',true);
 const material=clean([plan.title,plan.content,...graph.panels.map(p=>p.altText)].join(' '));
 if(/\b(?:rango|dominio|domain|range|respuesta|answer|solucion|solution|asintota|asymptote)\s*(?:es|is|:|=|horizontal\s+es)|(?:[fy]\(x\)|\by)\s*=/.test(material))
   add('','Revisa la descripción pública. No incluyas la solución o una fórmula oculta.');
 for(const p of graph.panels){
   const id=p.id,params=p.parameters,alt=clean(p.altText);
   const fail=(msg:string,unknown=false)=>add(id,msg,unknown);
   const {domain,unknown}=domainOf(text,p.variable||'x');
   if(unknown||degree.test(text)&&p.family==='SINE')fail('Se necesita precisar el dominio o la unidad angular.',true);
   if(!sameDomain(domain,p.domain))fail('El intervalo de definición no coincide con el enunciado.');
   for(const def of defs){
     if(pair){
       const index=text.indexOf(def.exp);
       const label=text.slice(0,index).match(/(?:grafica|panel|graph|curva)\s+([ab])\b[^.\n]{0,50}$/i)?.[1];
       if(!label){fail('Asigna cada fórmula explícitamente a A o B.',true);continue}
       if(label.toUpperCase()!==id)continue;
     }
     const match=matches(p,def);
     if(match===undefined)fail('No se reconoce con seguridad la fórmula o sus restricciones.',true);
     else if(!match)fail('La función, la variable o los coeficientes difieren de la expresión de la pregunta.');
   }
   const label=id.toLowerCase();
   const section=(s:string)=>!pair?s:s.split(/(?=grafica [ab]\b)/).filter(part=>part.startsWith('grafica '+label)).join(' ');
   const facts=section(solution);
   const units=text.match(/\b(?:[xt]\s+(?:en|in)|unidad(?:es)?\s+de\s+[xt]\s*[:=])\s*(mm|cm|km|ms|m|s|h|kg)\b/);
   if(units&&units[1]!==p.unit?.toLowerCase())fail('La unidad del eje no coincide con la pregunta.');
   if(p.domain&&/(?:dominio|domain)\s*:?\s*\(-∞,\s*∞\)/.test(facts))fail('La referencia privada ignora la restricción de dominio.');
   if(p.family==='LOG'&&((params.base!>1&&/decreciente|decreasing/.test(alt))||(params.base!<1&&/\bcreciente|increasing/.test(alt))))fail('La descripción del sentido del logaritmo no coincide.');
   if(p.family==='EXPONENTIAL'&&((params.a!*Math.log(params.base!)>0&&/decreciente|decreasing/.test(alt))||
     (params.a!*Math.log(params.base!)<0&&/\bcreciente|increasing/.test(alt))))fail('La descripción del crecimiento no coincide.');
   for(const [family,word] of Object.entries(familyWords)){
      if(family===p.family)continue;
      const assigned=new RegExp('(?:'+word.source+')\\w*\\s+'+label+'\\b');
      if(word.test(alt)||word.test(facts)||(!pair?word.test(text):assigned.test(text)))
        fail('La familia contradice el caso, la descripción o la referencia del panel.');
   }
   const factsText=(pair?'':text)+' '+alt;
   for(const m of factsText.matchAll(/\(\s*(-?(?:\d+(?:\.\d+)?|π\/2))\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/g)){
     const u=m[1].includes('π')?(m[1][0]==='-'?-1:1)*Math.PI/2:num(m[1]);
     if(!near(ordinate(p,u),num(m[2])))fail('El punto '+m[0]+' no pertenece a la curva.');
     if(/vert(?:ice|ex)[^()]{0,25}$/.test(factsText.slice(0,m.index))&&params.h!==u)fail('El vértice declarado no coincide.');
   }
   if(p.family==='QUADRATIC'){
     if((/hacia arriba|upward/.test(factsText)&&params.a!<0)||(/hacia abajo|downward/.test(factsText)&&params.a!>0))fail('La apertura contradice el caso.');
     const r=facts.match(/(?:rango|range)\s*:?\s*\[(-?\d+(?:\.\d+)?)\s*,\s*∞/);
     if(r&&(params.a!<0||num(r[1])!==params.k))fail('Revisa el extremo y la orientación del rango privado.');
   }
   if(p.family==='SINE'){
     const r=facts.match(/(?:rango|range)\s*:?\s*\[(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\]/);
     if(r&&(!near(num(r[1]),params.k!-Math.abs(params.a!))||!near(num(r[2]),params.k!+Math.abs(params.a!))))fail('La amplitud no coincide con el rango privado.');
   }
   if(p.family==='EXPONENTIAL'){
     const asym=facts.match(/\by\s*=\s*(-?\d+(?:\.\d+)?)/),cut=facts.match(/\(0\s*,\s*(-?\d+(?:\.\d+)?)\)/);
     if((asym&&num(asym[1])!==params.k)||(cut&&!near(num(cut[1]),ordinate(p,0))))fail('Revisa la asíntota y el corte vertical de la referencia privada.');
     if(/asintota|asymptote/.test(text+facts)&&(params.base!>1?domain?.min:domain?.max)!==undefined)fail('El dominio excluye el límite necesario para la asíntota.');
     if(/eje vertical|vertical axis/.test(text+facts)&&((domain?.min??-1)>0||(domain?.max??1)<0||(domain?.min===0&&domain.openMin)||(domain?.max===0&&domain.openMax)))fail('El dominio excluye el corte solicitado.');
   }
   if(/(?:marca|division).*una unidad/.test(text)&&(p.x.step!==1||p.y.step!==1))fail('La escala no coincide con las marcas unitarias.');
 }
 return issues;
}
