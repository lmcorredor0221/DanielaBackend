import {z} from 'zod';

const finite=z.number().finite().min(-1000).max(1000);
const axis=z.object({min:finite,max:finite,step:z.number().finite().min(0.001).max(1000)}).strict();
const parameter=finite.optional();
const panel=z.object({
  id:z.enum(['A','B']),
  family:z.enum(['QUADRATIC','LOG','SINE','EXPONENTIAL']),
  parameters:z.object({a:parameter,h:parameter,k:parameter,base:parameter,omega:parameter,phi:parameter}).strict(),
  x:axis,y:axis,
  variable:z.string().regex(/^[a-zA-Z]$/).optional(),
  unit:z.string().regex(/^[\p{L}0-9/%²³· ]{1,16}$/u).optional(),
  domain:z.object({min:finite.optional(),max:finite.optional(),openMin:z.boolean().optional(),openMax:z.boolean().optional()}).strict().optional(),
  altText:z.string().trim().min(4).max(300).regex(/^[^<>]+$/)
}).strict();
type Panel=z.infer<typeof panel>;

export const FunctionGraphSchema=z.object({
  version:z.number().int().min(1).max(2),
  panels:z.array(panel).min(1).max(2)
}).strict().superRefine(({panels,version},ctx)=>{
  panels.forEach(({id,family,parameters:p,x,y},i)=>{
    const fail=(field:string,message:string)=>ctx.addIssue({code:'custom',path:['panels',i,field],message});
    if(id!==(i?'B':'A'))fail('id','Identifica los paneles como A y luego B.');
    for(const [key,range] of [['x',x],['y',y]] as const){
      const ticks=(range.max-range.min)/range.step;
      if(ticks<2||ticks>24||range.min>0||range.max<0)fail(key,'Incluye el origen y entre 2 y 24 divisiones por eje.');
    }
    const expected={QUADRATIC:['a','h','k'],EXPONENTIAL:['a','base','h','k'],LOG:['base'],SINE:['a','omega','phi','k']}[family];
    if(expected.some(key=>!Object.hasOwn(p,key))||Object.keys(p).length!==expected.length){
      fail('parameters','Revisa los parámetros de la familia seleccionada.');return;
    }
    const {variable,domain:d,unit}=panels[i];
    if(version===1&&(family==='EXPONENTIAL'||variable||d||unit))fail('family','Utiliza el formato 2 para funciones exponenciales, variables o dominios.');
    if(d&&((d.min===undefined&&d.max===undefined)||(d.openMin&&d.min===undefined)||(d.openMax&&d.max===undefined)
      ||Math.max(d.min??-Infinity,x.min)>=Math.min(d.max??Infinity,x.max)))fail('domain','El intervalo debe tener longitud positiva dentro de la ventana.');
    if(family==='EXPONENTIAL'){
      if(!p.a||!p.base||p.base<=0||p.base===1)fail('parameters','La exponencial necesita a distinto de cero y base positiva distinta de 1.');
    }else if(family==='QUADRATIC'){
      if(!p.a||p.h!<x.min||p.h!>x.max||p.k!<=y.min||p.k!>=y.max)
        fail('parameters','La parábola requiere a distinto de cero y el vértice dentro de la ventana.');
    }else if(family==='LOG'){
      if(!p.base||p.base<=0||p.base===1||x.max<=1||y.min>=0||y.max<=0)
        fail('parameters','La base debe ser positiva y distinta de 1. Incluye (1, 0) y ambas ramas alrededor de ese punto.');
    }else{
      const cycles=(x.max-x.min)*Math.abs(p.omega!)/(2*Math.PI);
      if(!p.a||cycles<1||cycles>6||p.k!-Math.abs(p.a!)<=y.min||p.k!+Math.abs(p.a!)>=y.max)
        fail('parameters','Muestra entre uno y seis períodos, con las crestas y los valles dentro de la ventana.');
    }
    if(version===2&&x.min<x.max&&y.min<y.max){
      try{scenePanel(panels[i]);}catch{fail('x','La curva queda oculta o fuera de escala. Ajusta los ejes, los extremos y el dominio.');}
    }
  });
});
export type FunctionGraph=z.infer<typeof FunctionGraphSchema>;

export const graphGuidance=[
  'FUNCTION_GRAPH usa graph={version:2,panels:[...]} con uno o dos paneles A y B en orden. Cada panel contiene id,family,parameters,x,y,altText y opcionalmente variable,unit,domain.',
  'Nunca sustituyas una familia no admitida. Conserva variables y condiciones, usa variable y domain={min?,max?,openMin?,openMax?} si corresponde. Familias exactas: EXPONENTIAL y=a·base^(x-h)+k con {a,base,h,k}, QUADRATIC y=a(x-h)^2+k con {a,h,k}, LOG y=log_base(x) con {base}, SINE y=a sen(omega x+phi)+k en radianes con {a,omega,phi,k}.',
  'Cada eje es {min,max,step}, incluye el cero y entre 2 y 24 divisiones. Muestra el vértice, (1,0) del logaritmo o de 1 a 6 períodos con extremos visibles. altText describe la curva sin revelar la respuesta ni la fórmula oculta, en el idioma del taller.',
  'Para leer una curva usa FUNCTION_GRAPH con REQUIRED_INPUT e INITIAL. Si compara A y B incluye ambas. Si se pide dibujar no muestres la solución. No sustituyas una gráfica requerida por una tabla o una descripción.'
].join(' ');

/** Count only references to supplied figures, never a request to draw the answer. */
export function graphInputs(item:any):number {
  const normalized=[item?.question||item?.q||item?.prompt,item?.scenario]
    .filter(x=>typeof x==='string').join(' ').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
    .replace(/\b(?:dibuja|traza|construye|elabora|representa|draw|plot|sketch|dessine|trace|construa|desenhe)\s+(?:(?:un[ao]?|la|el|las|los|su|sus|the|a|les|le|os|as|duas|deux|dos|two|both|ambas|2)\s+){0,3}(?:grafic[ao]|graph(?:ique)?|courbe|curve|curva)s?\b/g,' ')
    .replace(/\b(?:sin|without|sans|sem|no)\s+(?:(?:usar|utilizar|mirar|using|utiliser|ver)\s+)?(?:(?:la|el|the|le|o|a)\s+)?(?:grafic[ao]|graph(?:ique)?|courbe|curve|curva)s?\b/g,' ');
  if (/\b(?:grafic[oa]|graph(?:ique)?)\s+(?:circular|de barras|de sectores|en barres)|\b(?:pie|bar) chart/.test(normalized))return 0;
  const graph='(?:grafic[ao]|graph(?:ique)?|courbe|curve|curva)';
  if(new RegExp('\\b(?:dos|two|deux|duas|ambas|both|2)\\s+'+graph+'s\\b|\\b'+graph+'s?\\s+a\\b.{0,35}\\b(?:y|and|et|e)\\s+b\\b|\\b'+graph+'\\s+b\\b').test(normalized))return 2;
  if(new RegExp('\\b'+graph+'\\s+(?:siguiente|anterior|adjunt[oa]|proporcionad[oa]|provided|de abajo|de arriba|muestra|mostrad[ao]|below|above|shown|suivant[e]?|ci-dessous|seguinte|abaixo|apresentad[oa]|a\\b(?!\\s+partir))|\\b(?:a partir de|segun|observa|observe|mira|compara|lee|interpreta|analiza|consulta|usando|from|using|read|use|see|look at|shown in|sur|lis|regarde|d.apres|selon|leia|conforme|veja)\\s+(?:(?:la|el|las|los|the|le|les|du|o|a|da|do|esta|este|this|following|provided|ambas|cada)\\s+){0,3}'+graph+'s?\\b').test(normalized))return 1;
  return 0;
}

/** Render a bounded, monotone-in-x polyline. Only mathematical domain ends get dots. */
function scenePanel({id,family,parameters:p,x,y,altText,variable,unit,domain:d}:Panel){
  const points:number[][]=[];
  let left=Math.max(x.min,d?.min??-Infinity),right=Math.min(x.max,d?.max??Infinity);
  const a=p.a!,h=p.h!,k=p.k!,b=p.base!;
  const knots:number[]=[];
  let value:(t:number)=>number;
  if(family==='LOG'){
    const lo=b**(b>1?y.min:y.max),hi=b**(b>1?y.max:y.min);
    left=Math.max(left,lo,Number.MIN_VALUE);right=Math.min(right,hi);
    value=t=>Math.log(t)/Math.log(b);
    for(const t of [1,b,b*b])if(t>left&&t<right)knots.push(t);
  }else if(family==='QUADRATIC'){
    const r=Math.sqrt(((a>0?y.max:y.min)-k)/a);
    left=Math.max(left,h-r);right=Math.min(right,h+r);
    value=t=>a*(t-h)**2+k;
    if(h>left&&h<right)knots.push(h);
  }else if(family==='EXPONENTIAL'){
    const inv=(v:number)=> (v-k)/a<=0?(b>1?-Infinity:Infinity):h+Math.log((v-k)/a)/Math.log(b);
    const increasing=a*Math.log(b)>0;
    left=Math.max(left,inv(increasing?y.min:y.max));right=Math.min(right,inv(increasing?y.max:y.min));
    value=t=>a*b**(t-h)+k;
  }else{
    const w=p.omega!,phi=p.phi!;
    value=t=>a*Math.sin(w*t+phi)+k;
    const start=Math.min(w*left+phi,w*right+phi)/(Math.PI/2);
    for(let j=0;j<=26;j++){
      const t=((Math.ceil(start)+j)*Math.PI/2-phi)/w;
      if(t>left&&t<right)knots.push(t);
    }
  }
  const bad=()=>{throw new Error('GRAPH_OUT_OF_SCALE')};
  if(!Number.isFinite(left+right)||(right-left)/(x.max-x.min)<0.04)bad();
  if(family==='EXPONENTIAL')for(let i=Math.ceil(left);i<=right&&right-left<=32;i++)if(i>left&&i<right)knots.push(i);
  const round=(n:number)=>Number(n.toPrecision(15));
  // A narrow window can collapse two distinct samples after rounding.
  const append=(u:number,v:number)=>{
    if(!Number.isFinite(u+v)||v<y.min-1e-7||v>y.max+1e-7||points.length>=768)bad();
    const projected=value(round(u));
    if(!Number.isFinite(projected)||Math.abs(projected-round(v))>1e-6*(1+Math.abs(v)))bad();
    if(!points.length||round(u)>points.at(-1)![0])points.push([round(u),round(v)]);
  };
  // Subdivide against the actual curve, using log-space near x=0.
  function sample(u:number,v:number,depth=0){
    const mid=family==='LOG'?Math.exp((Math.log(u)+Math.log(v))/2):(u+v)/2;
    const error=Math.abs(value(mid)-(value(u)+(value(v)-value(u))*(mid-u)/(v-u)));
    if(error*480/(y.max-y.min)>0.25){
      if(depth>=16||mid===u||mid===v)bad();
      sample(u,mid,depth+1);sample(mid,v,depth+1);
    }else append(v,value(v));
  }
  append(left,value(left));
  const edges=[left,...knots.sort((u,v)=>u-v),right];
  const count=Math.ceil((family==='SINE'?256:160)/(edges.length-1));
  for(let i=1;i<edges.length;i++){
    const lo=edges[i-1],hi=edges[i];
    let prev=lo;
    for(let j=1;j<=count;j++){
      const t=j===count?hi:family==='LOG'?Math.exp(Math.log(lo)+(Math.log(hi)-Math.log(lo))*j/count):lo+(hi-lo)*j/count;
      if(t>prev)sample(prev,t);
      prev=t;
    }
  }
  const ys=points.map(pt=>pt[1]);
  if(points.length<3||(Math.max(...ys)-Math.min(...ys))/(y.max-y.min)<0.04)bad();
  const end=(at:number,limit:number|undefined,open?:boolean)=>at===limit?(open?'open':'closed'):'arrow';
  return {id,x,y,altText,points,variable:variable||'x',unit,ends:[end(left,d?.min,d?.openMin),end(right,d?.max,d?.openMax)]};
}
export function graphScene(graph:FunctionGraph){
  return {version:1,panels:graph.panels.map(scenePanel)};
}
export type GraphScene=ReturnType<typeof graphScene>;
