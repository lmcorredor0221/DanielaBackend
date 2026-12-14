import {z} from 'zod';

const finite=z.number().finite().min(-1000).max(1000);
const axis=z.object({min:finite,max:finite,step:z.number().finite().min(0.001).max(1000)}).strict();
const parameter=finite.optional();
const panel=z.object({
  id:z.enum(['A','B']),
  family:z.enum(['QUADRATIC','LOG','SINE']),
  parameters:z.object({a:parameter,h:parameter,k:parameter,base:parameter,omega:parameter,phi:parameter}).strict(),
  x:axis,y:axis,
  altText:z.string().trim().min(4).max(300).regex(/^[^<>]+$/)
}).strict();
type Panel=z.infer<typeof panel>;

export const FunctionGraphSchema=z.object({
  version:z.number().int().min(1).max(1),
  panels:z.array(panel).min(1).max(2)
}).strict().superRefine(({panels},ctx)=>{
  panels.forEach(({id,family,parameters:p,x,y},i)=>{
    const fail=(field:string,message:string)=>ctx.addIssue({code:'custom',path:['panels',i,field],message});
    if(id!==(i?'B':'A'))fail('id','Identifica los paneles como A y luego B.');
    for(const [key,range] of [['x',x],['y',y]] as const){
      const ticks=(range.max-range.min)/range.step;
      if(ticks<2||ticks>24||range.min>0||range.max<0)fail(key,'Incluye el origen y entre 2 y 24 divisiones por eje.');
    }
    const expected={QUADRATIC:['a','h','k'],LOG:['base'],SINE:['a','omega','phi','k']}[family];
    if(expected.some(key=>!Object.hasOwn(p,key))||Object.keys(p).length!==expected.length){
      fail('parameters','Revisa los parámetros de la familia seleccionada.');return;
    }
    if(family==='QUADRATIC'){
      if(!p.a||p.h!<=x.min||p.h!>=x.max||p.k!<=y.min||p.k!>=y.max)
        fail('parameters','La parábola requiere a distinto de cero y el vértice dentro de la ventana.');
    }else if(family==='LOG'){
      if(!p.base||p.base<=0||p.base===1||x.max<=1||y.min>=0||y.max<=0)
        fail('parameters','La base debe ser positiva y distinta de 1. Incluye (1, 0) y ambas ramas alrededor de ese punto.');
    }else{
      const cycles=(x.max-x.min)*Math.abs(p.omega!)/(2*Math.PI);
      if(!p.a||cycles<1||cycles>6||p.k!-Math.abs(p.a!)<=y.min||p.k!+Math.abs(p.a!)>=y.max)
        fail('parameters','Muestra entre uno y seis períodos, con las crestas y los valles dentro de la ventana.');
    }
  });
});
export type FunctionGraph=z.infer<typeof FunctionGraphSchema>;

export const graphGuidance=[
  'FUNCTION_GRAPH usa graph={version:1,panels:[...]} con uno o dos paneles A y B en orden. Cada panel contiene solo id,family,parameters,x,y,altText.',
  'Familias exactas: QUADRATIC y=a(x-h)^2+k con {a,h,k}, LOG y=log_base(x) con {base}, SINE y=a sen(omega x+phi)+k en radianes con {a,omega,phi,k}.',
  'Cada eje es {min,max,step}, incluye el cero y entre 2 y 24 divisiones. Muestra el vértice, (1,0) del logaritmo o de 1 a 6 períodos con extremos visibles. altText describe la curva sin revelar la respuesta ni la fórmula oculta, en el idioma del taller.',
  'Para leer una curva usa FUNCTION_GRAPH con REQUIRED_INPUT e INITIAL. Si compara A y B incluye ambas. Si se pide dibujar no muestres la solución. No sustituyas una gráfica requerida por una tabla o una descripción.'
].join(' ');

/** Count only references to supplied figures, never a request to draw the answer. */
export function graphInputs(item:any):number {
  const normalized=[item?.question||item?.q||item?.prompt,item?.scenario,...(Array.isArray(item?.hints)?item.hints:[])]
    .filter(x=>typeof x==='string').join(' ').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
    .replace(/\b(?:dibuja|traza|construye|elabora|representa|draw|plot|sketch|dessine|trace|construa|desenhe)\s+(?:(?:un[ao]?|la|el|las|los|su|sus|the|a|les|le|os|as|duas|deux|dos|two|both|ambas|2)\s+){0,3}(?:grafic[ao]|graph(?:ique)?|courbe|curve|curva)s?\b/g,' ')
    .replace(/\b(?:sin|without|sans|sem|no)\s+(?:(?:usar|utilizar|mirar|using|utiliser|ver)\s+)?(?:(?:la|el|the|le|o|a)\s+)?(?:grafic[ao]|graph(?:ique)?|courbe|curve|curva)s?\b/g,' ');
  const graph='(?:grafic[ao]|graph(?:ique)?|courbe|curve|curva)';
  if(new RegExp('\\b(?:dos|two|deux|duas|ambas|both|2)\\s+'+graph+'s\\b|\\b'+graph+'s?\\s+a\\b.{0,35}\\b(?:y|and|et|e)\\s+b\\b|\\b'+graph+'\\s+b\\b').test(normalized))return 2;
  if(new RegExp('\\b'+graph+'\\s+(?:siguiente|anterior|adjunt[oa]|de abajo|de arriba|muestra|mostrad[ao]|below|above|shown|suivant[e]?|ci-dessous|seguinte|abaixo|apresentad[oa]|a\\b(?!\\s+partir))|\\b(?:a partir de|segun|observa|observe|mira|compara|lee|interpreta|analiza|consulta|usando|from|using|read|use|see|look at|shown in|sur|lis|regarde|d.apres|selon|leia|conforme|veja)\\s+(?:(?:la|el|las|los|the|le|les|du|o|a|da|do|esta|este|this|following|provided|ambas|cada)\\s+){0,3}'+graph+'s?\\b').test(normalized))return 1;
  return 0;
}

const round=(v:number)=>Number(v.toPrecision(7));
/** Clip analytically before sampling. A log is sampled on y, so x=0 is never evaluated. */
function scenePanel({id,family,parameters:p,x,y,altText}:Panel){
  const points:number[][]=[];
  if(family==='LOG'){
    const top=Math.log(x.max)/Math.log(p.base!);
    const lo=p.base!>1?y.min:Math.max(y.min,top);
    const hi=p.base!>1?Math.min(y.max,top):y.max;
    for(let i=0;i<=160;i++){
      const v=lo+(hi-lo)*i/160;
      points.push([round(Math.max(Number.MIN_VALUE,p.base!**v)),round(v)]);
    }
  }else if(family==='QUADRATIC'){
    const r=Math.sqrt(((p.a!>0?y.max:y.min)-p.k!)/p.a!);
    const left=Math.max(x.min,p.h!-r),right=Math.min(x.max,p.h!+r);
    for(let i=-80;i<=80;i++){
      const u=p.h!+i/80*(i<0?p.h!-left:right-p.h!);
      points.push([round(u),round(p.a!*(u-p.h!)**2+p.k!)]);
    }
  }else{
    for(let i=0;i<=256;i++){
      const u=x.min+(x.max-x.min)*i/256;
      points.push([round(u),round(p.a!*Math.sin(p.omega!*u+p.phi!)+p.k!)]);
    }
  }
  return {id,x,y,altText,points};
}
export function graphScene(graph:FunctionGraph){
  return {version:1,panels:graph.panels.map(scenePanel)};
}
export type GraphScene=ReturnType<typeof graphScene>;
