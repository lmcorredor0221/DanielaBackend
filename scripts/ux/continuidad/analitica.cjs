'use strict';
// Ejecutar con Node desde el backend. Los ficheros de producto se sirven directamente.
const { chromium } = require('playwright');
const { expect } = require('@playwright/test');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '../../..');
const front = path.join(root, 'mockup');
const antes = process.argv.includes('--antes');
const base = '6f8e505fd2966f0cc4beba6554d523e6ae48ab7c';
const dir = path.join(root, 'output/ux2/analitica', antes ? 'antes' : '');
const supportOnly = process.argv.includes('--bl04');
const args = process.argv.slice(2).filter(x => !x.startsWith('--'));
const titles = [
  "Elegir vista",
  "Consultar resultados",
  "Abrir caso individual",
  "Consultar ficha",
  "Revisar evaluación individual",
  "Filtrar estudiantes",
  "Comparar focos",
  "Revisar evidencia",
  "Examinar matriz",
  "Abrir revisión",
  "Preparar guía docente",
  "Consultar soporte del diagnóstico",
  "Ordenar mapa",
  "Explorar mapa",
  "Interpretar recomendación",
  "Elegir destinatarios",
  "Preparar recursos",
  "Revisar práctica",
  "Configurar recuperación",
  "Aprobar asignación",
  "Recuperar entregas",
  "Retomar refuerzo",
  "Examinar caso",
  "Validar en clase",
  "Aprobar recuperación",
  "Rectificar recuperación",
  "Elegir ámbito",
  "Ponderar ayuda",
  "Definir nivel de evidencia",
  "Asignar intervención",
  "Fijar cierre y grupo",
  "Definir recuperación",
  "Recuperar revisión",
  "Guardar borrador",
  "Publicar parámetros",
  "Simular dominio",
  "Consultar bandeja",
  "Abrir entrega",
  "Aprobar propuesta",
  "Modificar nota",
  "Corregir por pregunta",
  "Publicar resultado",
  "Resolver intervención",
  "Consultar traza matemática",
  "Registrar revisión técnica",
  "Exportar traza",
  "Diagnosticar brechas",
  "Preparar taller de refuerzo",
  "Consultar recuperación",
  "Revertir crédito",
  "Elegir taller",
  "Interpretar distribución",
  "Simular ajuste",
  "Aplicar ajuste",
  "Consultar historial",
  "Recuperar operación",
  "Simular reversión",
  "Confirmar reversión"
];
fs.mkdirSync(dir, {recursive:true});
const state = { actions:[], assertions:[], requests:[], errors:[], sources:{} };
let page, browser, ctx, origin, current, fx;
const results = new Map();
const serve = http.createServer((req,res) => {
  const name = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
  if (!/^(index\.html|config\.json|(?:js|css|img)\/[\w./-]+)$/.test(name) || name.includes('..')) {
    res.writeHead(404).end(); return;
  }
  try {
    const bytes = antes && /^js\/views\/docente\/(review|gauss)\.js$/.test(name)
      ? execFileSync('git', ['show', base + ':' + name], {cwd:front})
      : fs.readFileSync(path.join(front,name));
    state.sources[name]=createHash('sha256').update(bytes).digest('hex');
    res.setHeader('Content-Type',({'.js':'text/javascript','.css':'text/css','.json':'application/json','.html':'text/html','.svg':'image/svg+xml'})[path.extname(name)] || 'application/octet-stream');
    res.end(bytes);
  } catch {res.writeHead(404).end();}
});
const write=(file,data)=>fs.writeFileSync(path.join(dir,file), typeof data==='string'?data:JSON.stringify(data,null,2)+'\n','utf8');
const id = n => 'D' + String(n).padStart(3,'0');
const baseRoutes={
  '/auth/me':{id:'D',role:'docente',tenantId:'Ensayo',name:'Docente de prueba'},
  '/settings/branding':{institution:{name:'Prácticas de aula'},branding:{}},
  '/academic/periods':{periods:[{id:'p1',name:'2026-I',lifecycleStatus:'ACTIVE'}]},
  '/academic/sections':{sections:[{id:'sec',teacherId:'D',subjectId:'alg',group:'A',periodId:'p1',status:'ACTIVE'}]},
  '/academic/subjects':{subjects:[{id:'alg',name:'Álgebra',code:'MAT'}]},
  '/notifications':{notifications:[],unreadCount:0},
};
function record(action,control,value) {state.actions.push({id:current,action,control,value});}
async function scenario(file){
  if(ctx) await ctx.close();
  fx=require('./analitica-'+file+'.cjs').fixture();
  ctx=await browser.newContext({viewport:{width:1440,height:1050},locale:'es-CO',timezoneId:'America/Bogota',serviceWorkers:'block'});
  await ctx.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(!u.pathname.startsWith('/api/'))return route.continue();
    const key=u.pathname.replace(/^\/api\/v1/,'');
    const body=req.postData()?req.postDataJSON():{}, method=req.method();
    const rec={id:current,method,key,params:Object.fromEntries(u.searchParams),body};
    state.requests.push(rec);
    try{
      const data = fx.api(rec) ?? (method==='GET'?baseRoutes[key]:null);
      if(data===undefined || data===null){rec.unhandled=true;return route.fulfill({status:404,json:{error:{message:'No se preparó '+key}}});}
      if (data.disconnect) {rec.disconnect=true;return route.abort('connectionfailed');}
      rec.status=data.httpStatus||200;
      return route.fulfill({status:rec.status,json:data});
    }catch(err){
      state.errors.push({id:current,error:String(err)});return route.fulfill({status:500,json:{error:{message:String(err)}}});
    }
  });
  page=await ctx.newPage();
  page.on('pageerror',err=>state.errors.push({id:current,error:err.message}));
  page.setDefaultTimeout(4500);
}
const loc=q=>page.locator(q), act=a=>'[data-act="'+a+'"]';
const modal='#overlay form';
const getUrl=()=>page.url().split('#')[1]||'';
async function go(view){
  record('navegar',view);
  await page.goto(origin+'/#/docente/'+view);
  await page.waitForFunction(()=>window.App?.S()?.session?.auth && App.routeViewsLoaded?.has('docente'));
}
async function click(q){record('clic',q);await loc(q).click()}
async function select(q,x){record('elegir',q,x);await loc(q).selectOption(String(x))}
async function fill(q,x){record('escribir',q,x);await loc(q).fill(String(x))}
async function key(q,x){record('tecla',q,x);await loc(q).press(x)}
async function submit(){await click('#overlay form button[type=submit]')}
async function reload(){record('recargar',getUrl());await page.reload()}
async function check(q,value,kind='text'){
  const target=loc(q), assertion = expect(target);
  const entry={id:current,control:q,check:kind,expected:value instanceof RegExp?String(value):value};
  state.assertions.push(entry);
  if(kind==='text')await assertion.toContainText(value);
  else if(kind==='value')await assertion.toHaveValue(value);
  else if(kind==='count')await assertion.toHaveCount(value);
  else if(kind==='visible')await assertion.toBeVisible();
  else if(kind==='disabled')await assertion.toBeDisabled();
  else if(kind==='focus')await assertion.toBeFocused();
  else if(kind==='checked')await assertion.toBeChecked();
  else if(kind==='attr')await assertion.toHaveAttribute(...value);
  else throw new Error('Comprobación desconocida '+kind);
  entry.ok=true;
}
const see=q=>check(q,true,'visible'),count=(q,n)=>check(q,n,'count');
function same(desc,actual,expected){
  const entry={id:current,desc,actual,expected};state.assertions.push(entry);
  expect(actual,desc).toEqual(expected);
  entry.ok=true;
}
function calls(pattern,method='POST'){return state.requests.filter(r=>r.method===method&&pattern.test(r.key))}
async function shot(name=current){
  await page.screenshot({path:path.join(dir,name+'.jpg'),fullPage:true,quality:79,animations:'disabled'});
  record('captura',name+'.jpg');
}
async function test(n,observed,fn){
  current=id(n);
  const start=state.assertions.length,errStart=state.errors.length;
  const record={id:current,agente:'D',tipo:'UI simulada',estado:'Parcial',objetivo:titles[n-87],observado:'',evidencia:'analitica/'+(antes?'antes/':'')+current+'.json'};
  results.set(n,record);
  try{
    await fn();
    expect(state.assertions.length).toBeGreaterThan(start);
    expect(state.errors.slice(errStart)).toEqual([]);
    await shot();
    record.estado='OK';record.observado=observed;
    console.log(current,'OK');
  }catch(err){
    record.estado='Bloqueo';record.observado=String(err.message).split('\n')[0].slice(0,260);
    await shot().catch(()=>{});
    console.error(current,err.message.slice(0,720),err.stack?.split('\n').filter(l=>l.includes('analitica-')).slice(-3));
    record.error=err.message;
    throw err;
  }finally{
    write(current+'.json',{...record,url:getUrl(),actions:state.actions.filter(x=>x.id===current),
      assertions:state.assertions.slice(start),requests:state.requests.filter(x=>x.id===current),errors:state.errors.slice(errStart)});
  }
}
const tools={test,go,check,see,count,same,loc,act,click,select,fill,key,submit,reload,shot,calls,record,modal,write,antes,supportOnly,
  get page(){return page},get fx(){return fx}};
async function main(){
  await new Promise(resolve=>serve.listen(0,'127.0.0.1',resolve));
  origin='http://127.0.0.1:'+serve.address().port;
  browser=await chromium.launch({headless:true});
  const files=args.length?args:antes?['review','gauss']:['group','mastery','review','gauss'];
  for(const name of files){
    if(!['review','gauss','group','mastery'].includes(name))throw Error('Módulo desconocido');
    current='inicio-'+name;
    try{
      await scenario(name);
      await require('./analitica-'+name+'.cjs').run(tools);
    }catch(err){
      process.exitCode=1;
      console.log('Error de recorrido',name,err.message.slice(0,600));
      console.log('Solicitudes recientes',state.requests.slice(-7).map(r=>r.key+(r.unhandled?' sin preparar':'')),state.errors.slice(-3));
      if(page&&!page.isClosed()) console.log((await loc('body').innerText()).slice(-550));
    }
  }
  const notes = [...results].sort((a,b)=>a[0]-b[0]).map(x=>x[1]);
  const cols='id;agente;tipo;estado;objetivo;observado;evidencia'.split(';');
  const suffix=supportOnly?'-bl04':args.length?'-'+files.join('-'):'';
  const line=row=>row.map(v=>String(v).replace(/[;\r\n]/g,' ')).join(';');
  write('casos'+suffix+'.csv',[line(cols),...notes.map(r=>line(cols.map(c=>r[c])))].join('\r\n')+'\r\n');
  write('ejecucion'+suffix+'.json',{...state,source:antes?base:'checkout',browser:browser.version(),files});
  const unhandled=state.requests.filter(r=>r.unhandled).map(r=>r.key);
  console.log('Casos',notes.length,'sin contrato', [...new Set(unhandled)]);
  if(!args.length&&!antes && (notes.length!==58||state.errors.length||unhandled.length))process.exitCode=1;
}
main().catch(err=>{console.error(err);process.exitCode=1}).finally(async()=>{await browser?.close();serve.close()});
