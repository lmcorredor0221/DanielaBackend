"""Publicación normal desde la cuenta docente del aula aislada. Sin proveedores externos."""
import argparse, json, time
from recorrido import ROOT, BASE, Record, sync_playwright

SUITE = 'estudiante'
SUBJECT = "sub_math"
SECTION = "ux_section_1"
TITLE = 'Práctica de masas'
STATE = ROOT / SUITE / 'publicacion.json'

def api(r,method,path,body=None,options=None):
    assert path.startswith('/api/v1/')
    result=r.p.evaluate("""async ([method,path,data,options])=>{
        try { return {result:await App.api[method](path,data||undefined,options||undefined)} }
        catch (err){return {error:[err.status,err.code,err.message,err.issues]}}
    }""",[method,path,body,options])
    if result.get("error"):
        raise RuntimeError(str(result['error'])[:820])
    return result["result"]

def content(level,due):
    def question(i,case,text,answer,hints):
        return dict(id='masa_p'+str(i),scenario=case,question=text,maxPoints=10,expectedSolution=str(answer),
          semanticVerificationRequired=False,mathVerification=dict(kind='NUMERIC',expectedExpression=str(answer)),
          mathVerificationPolicy=dict(version=1,verificationMode='DETERMINISTIC',normalizationMode='RULES_ONLY'),
          hints=hints,curriculum=dict(competencyIds=['c1'],learningObjectiveIds=['obj1'],conceptIds=['con1'],criterionIds=['crit1']))
    q1=question(1,'Una pesa roja y una pesa azul equilibran una masa de cinco kilogramos. La azul pesa tres kilogramos. La igualdad es x + 3 = 5. Comprueba por sustitución.',
                '¿Cuántos kilogramos pesa la pesa roja? Escribe solo el número.',2,
                ['Identifica la masa total y la que ya conoces.','Piensa qué operación deshace una suma.','Resta la masa azul de la masa total y comprueba sumando.'])
    q2=question(2,'Se forma un cuadrado con fichas de un kilogramo cada una. Hay cuatro fichas en cada lado. El cuadrado está completamente cubierto. Comprueba la igualdad masa = lado × lado.',
                'Envía solo el valor numérico común. ¿Cuántas fichas forman el cuadrado? ¿Cuántos kilogramos pesa en total?',16,
                ['Dibuja las filas completas.','Cada fila tiene tantas fichas como filas hay.','Multiplica el número de filas por las fichas de cada fila y por la masa individual.'])
    q2['supportPlan']=dict(type='FUNCTION_GRAPH',trigger='ON_REQUEST',usage='SCAFFOLD',title='Masa según el lado',reviewed=True,
      graph=dict(version=1,panels=[dict(id='A',family='QUADRATIC',parameters=dict(a=1,h=0,k=0),x=dict(min=0,max=5,step=1),
        y=dict(min=-5,max=25,step=5),altText='Curva de la masa en kilogramos frente al número de fichas del lado del cuadrado.')]))
    q3=question(3,'Tres cajas idénticas tienen una masa total de veintiún kilogramos. Representa la igualdad 3x = 21 y comprueba la solución por sustitución.',
                '¿Cuántos kilogramos pesa cada caja? Escribe solo el número.',7,
                ['Recuerda que todas las cajas pesan lo mismo.','Reparte el total en grupos iguales.','Divide la masa del conjunto entre la cantidad de cajas y comprueba multiplicando.'])
    config=dict(schemaVersion=2,creationMode='MANUAL',language='es',scoringPolicy='QUESTION_HELP_V1',evalMode='Manual',
      academicContext=dict(subjectId=SUBJECT,gradeLevel=level),title=TITLE,
      objective='Calcular masas en kilogramos al despejar la incógnita y comprobar la igualdad por sustitución.',
      knowledgeMode='AI_ONLY',hintGenerationMode='TEACHER',maxHints=3,competencyIds=['c1'],
      rubricCriteria=[dict(id='crit1',name='Calcula la masa pedida',description='Determina el valor numérico en kilogramos en cada situación.',weight=100)],
      phases=[dict(name=name,items=[item]) for name,item in zip(['Comparar pesas','Organizar fichas','Repartir masas'],[q1,q2,q3])])
    return dict(title=TITLE,subjectId=SUBJECT,config=config,publication=dict(targetSectionIds=[SECTION],dueDate=due,
                weight=20,isGraded=True,evalMode='Manual',notify=False))

def publish(r,level,update=False,*,file=STATE,factory=content,legacy=False):
    file.parent.mkdir(parents=True,exist_ok=True)
    initial=len(r.events)
    state=json.loads(file.read_text('utf8')) if file.exists() else dict(url=BASE,due=int(time.time()*1000)+86400000*5)
    lesson=factory(level,state['due'])
    if state["url"]!=BASE: raise ValueError('Evitar mezclar aulas')
    def save():
        file.write_text(json.dumps(state,indent=2,ensure_ascii=False),'utf8')
    if state.get('published'):
        return state['published']
    path='/api/v1/authoring/drafts'
    if not state.get('draft'):
        created=api(r,'post',path,lesson)['draft']
        state['draft']=created['id']
        save()
        print("Borrador guardado",state['draft'])
    path+='/'+state['draft']
    draft=api(r,'get',path)['draft']
    if update:
        draft=api(r,'put',path,dict(**lesson,expectedRevision=draft['revision']))['draft']
        state.pop('prepared',None);save()
    def advance(suffix,**body):
        result=api(r,'post',path+'/'+suffix,dict(expectedRevision=draft['revision'],**body))
        print(suffix,result.get('draft',{}).get('status'),flush=True)
        return result.get('draft',result)
    if draft['status'] not in ('APPROVED','PUBLISHED'):
        if not draft['config'].get('pedagogicalWelcome'):
            draft=advance('pedagogical-welcome/manual',opening='Hoy vas a calcular la masa de distintos grupos de objetos. Identifica la operación que relaciona los datos en cada caso.')
        if draft['status']!='IN_REVIEW':
            draft=advance('review',method='TEACHER',teacherConfirmed=True)
        if state.get('prepared')!=draft['revision']:
            draft=advance('prepare-publication')
            state['prepared']=draft['revision'];save()
        assert draft['config']['scoringPolicy']==('RUBRIC_LEGACY' if legacy else 'QUESTION_HELP_V1')
        for phase in draft['config']['phases']:
            for item in phase['items']:
                assert item['mathVerificationPolicy']['normalizationMode']=='RULES_ONLY'
                assert item['mathVerificationPolicy']['verificationMode']=='DETERMINISTIC'
                assert not item.get('semanticVerificationRequired') and item['mathVerification']['kind']=='NUMERIC'
        draft=advance('approve',contentHash=draft['contentHash'])
    result=advance('publish')
    assert result['status']=='PUBLISHED' and result['assignedSectionsCount']==1
    state['published']=dict(workshop=result['workshopId'],assignment=result['assignments'][0]['id'],revision=result['publishedVersionNumber'],title=lesson['title'])
    state['events']=r.events[initial:]
    save()
    print(state['published'])
    return state['published']

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--level',default='Pregrado')
    parser.add_argument('--update',action='store_true')
    args=parser.parse_args()
    with sync_playwright() as engine:
        b=engine.chromium.launch()
        r=Record(b,'D',SUITE)
        try:
            try:
                r.login()
            except Exception:
                print('Acceso docente',[(e['target'],e.get('status')) for e in r.events if e['op']=='POST'][-3:])
                raise
            publish(r,args.level,args.update)
        finally:
            b.close()
