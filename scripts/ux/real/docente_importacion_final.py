"""D156. DOCX genuino usado exclusivamente en el ciclo institucional sin proveedor."""
from pathlib import Path
import json,subprocess,hashlib,zipfile,os,sys
from xml.etree import ElementTree
from recorrido import ROOT,SERVER,now,sync_playwright
from estudiante_ciclo import CYCLE,login
from estudiante_publicar import api
OUT=ROOT/'docente'/'D'
DOC=OUT/'Autoría-validacion-final.docx'
PUBLIC=['1. Comprueba tu respuesta por sustitución.','2) Calcula el valor y justifica tu respuesta.']
PRIVATE=['5. Resuelve x + 3 = 8. Respuesta esperada: x = 5.',
    '6. Calcula 2 + 2. La respuesta es 4.','7. Calcula 2 + 2. Solución — 4.',
    '8. Calcula 2 + 2. Solución 4.', '9. Comprueba la ecuación. **Respuesta correcta:** x = 5.',
    '10. Calcula la masa. La solución es 4.']
ALL=['Autoría de ecuaciones en física','Resuelve la igualdad x + 3 = 8 en una balanza.']+PUBLIC+PRIVATE
def make():
    library=Path.home()/'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/docx'
    script="""const data=JSON.parse(require('fs').readFileSync(0,'utf8'));
const {Document,Paragraph,Packer,TextRun,HeadingLevel}=require(data.library);
const d=new Document({creator:'Equipo de pruebas',title:data.lines[0],sections:[{properties:{page:{size:{width:12240,height:15840},margin:{top:1440,left:1440,bottom:1440,right:1440}}},children:data.lines.map((text,i)=>new Paragraph({heading:i===0?HeadingLevel.HEADING_1:undefined,spacing:{after:180},children:[new TextRun({text,size:i===0?32:23,font:'Arial'})]}))}]});
Packer.toBuffer(d).then(raw=>require('fs').writeFileSync(data.path,raw,{flag:'wx'}));"""
    if not DOC.exists():
        subprocess.run(['node','-e',script],input=json.dumps(dict(library=str(library),path=str(DOC),lines=ALL)).encode(),check=True)
    with zipfile.ZipFile(DOC) as f:
        assert not f.testzip() and 'word/document.xml' in f.namelist()
        data=ElementTree.fromstring(f.read('word/document.xml'))
        ns={'w':'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
        assert [e.text for e in data.findall('.//w:t',ns)]==ALL
    print('DOCX validado con',len(PUBLIC),'consignas y',len(PRIVATE),'controles negativos.',flush=True)

def verify(r):
    cfg=api(r,'get','/api/v1/ai/config')['config']
    assert cfg['tenantId']=='inst_ciclo' and cfg['hasKey']==dict(deepseek=False,openai=False,gemini=False)
    assert cfg['activeProvider'] not in ('mock','mock-provider')
    return {'institucion':cfg['tenantId'],'clavesConfiguradas':cfg['hasKey'],'actualizado':cfg.get('updatedAt')}

def acciones_publicas(events):
    start=next(i for i,x in enumerate(events) if x['target']=='/api/v1/ai/config')
    return [{k:v for k,v in x.items() if k in ('at','op','target','status','value')} for x in events[start:] if not x['target'].startswith('<Locator')]

def test(r):
    assert not (OUT/'importacion-final.json').exists()
    r.folder=OUT
    before=verify(r)
    r.tab('create')
    r.wait('#studio-class')
    if r.loc('#studio-class').input_value()!='cycle_section_2':r.select('#studio-class','cycle_section_2')
    assert r.loc('#studio-class').input_value()=='cycle_section_2'
    title=r.p.locator('[data-in=crStartTitle]').first
    if title.count():
        if not title.is_visible():
            summary=title.locator('xpath=ancestor::details[not(@open)]/summary').filter(visible=True).first
            if summary.count():r.click(summary)
        if title.is_visible():r.fill(title,'Autoría de ecuaciones en física')
    r.click('[data-m=DOCUMENT]')
    r.p.locator('#cr-pdf-file').first.set_input_files(str(DOC))
    r.event('cargar docx',DOC.name)
    assert verify(r)==before
    with r.p.expect_response(lambda z:z.url.endswith('/authoring/parse-document'),timeout=50000) as response:
        r.click('#overlay form [type=submit]')
    assert response.value.ok,response.value.status
    data=response.value.json()
    op=api(r,'get','/api/v1/authoring/operations/'+data['operationId'])['operation']
    assert op['tenantId']==before['institucion'] and op['status']=='COMPLETED'
    assert verify(r)==before
    for k in ['promptTokens','completionTokens','cachedTokens','costUsd']:assert float(op[k])==0
    assert data['extractionMethod']=='HEURISTIC' and not data['stagesReused']['candidate']
    r.wait('[data-testid=document-question-summary]')
    rows=r.p.locator('[data-testid=document-review-question]')
    raw=[q.inner_text() for q in rows.all()]
    got=[it['question'] for ph in data['config']['phases'] for it in ph['items']]
    report=dict(id='D156',at=now(),institucion=before,seccion='cycle_section_2',archivo=DOC.name,
        sha256=hashlib.sha256(DOC.read_bytes()).hexdigest(),publicas=PUBLIC,privadas=PRIVATE,
        lectura=data['extractionMethod'],operacion=op['id'],reutilizacion=data['stagesReused'],modelo=op['model'],
        consumo={k:op[k] for k in ['promptTokens','completionTokens','cachedTokens','costUsd','usageStatus','usageSource']},
        preguntas=got,seleccion=raw,acciones=acciones_publicas(r.events),navegador=r.b.version)
    assert all(s in data['markdownText'] for s in PUBLIC+PRIVATE),data['markdownText'][:530]
    assert got==PUBLIC and len(raw)==2 and all(PUBLIC[i] in row for i,row in enumerate(raw)),(got,raw)
    assert all(q.locator('input').first.is_checked() for q in rows.all())
    assert not any(i.get('expectedSolution') for ph in data['config']['phases'] for i in ph['items'])
    assert data['provenance']['extractedQuestionsCount']==2
    assert not r.errors and not any('/ai/' in a['target'] and a['op']=='POST' for a in r.events)
    r.p.locator('[data-testid=document-question-summary]').first.scroll_into_view_if_needed()
    rows.last.scroll_into_view_if_needed()
    r.snap('importacion-final')
    report.update(estado='OK',captura='importacion-final.jpg',resultado='Las ocho líneas numeradas constan en el texto leído. Las dos consignas públicas son las únicas candidatas, seleccionadas de forma predeterminada. Ninguna de las seis líneas con soluciones se ofrece como pregunta.')
    (OUT/'importacion-final.json').write_text(json.dumps(report,ensure_ascii=False,indent=1),encoding='utf8')
    print('D156',got,report['consumo'],flush=True)

if __name__=='__main__':
    make()
    if '--leer' in sys.argv:
        assert CYCLE['tenant']=='inst_ciclo'
        SERVER.clear()
        SERVER.update(CYCLE)
        with sync_playwright() as pw:
            b=pw.chromium.launch()
            try:
                r=login(b,'D')
                r.p.set_default_timeout(9000)
                try:test(r)
                except Exception:
                    r.snap('incidente-importacion-final')
                    print(r.act()[-490:])
                    raise
            finally:b.close()
