from docente_base import *

def rubrica(r):
    e=Editor(r,'criterios')
    e.first()
    e.tab('Rúbrica')
    for label,weight in [('Despeje equivalente',25),('Comprobación por sustitución',50)]:
        modal(e,'@crAddCriterion')
        e.submit(name=label,weight=weight,desc=label+' con razonamiento explícito.')
    e.test(207,'Redactar criterios con pesos propios','Aparecen los dos criterios añadidos y se ofrece normalizar su suma.',e.q('@crNormalizeRubric').first.is_enabled() and '75' in r.text())
    e.click('@crNormalizeRubric')
    c=savecfg(e)['rubricCriteria']
    e.test(208,'Normalizar pesos','El servidor devolvió los pesos proporcionales 33 y 67.',[i['weight'] for i in c]==[33,67])

def intentos(r):
    e=seeded(r,'intentos')
    modal(e,'@crResponsePolicy')
    e.submit(attempts=2,recommend=2,helps=0,afterHelpLimit='KEEP_REVISING',context='LATEST_ONLY')
    first=savecfg(e)['responsePolicy']
    assert first['maxAttemptsPerItem']==2 and first['maxHelpDeliveries']==0
    modal(e,'@crResponsePolicy')
    e.submit(attempts=20,recommend=10,helps=3,afterHelpLimit='REVIEW_AND_CONTINUE',context='CUMULATIVE')
    last=savecfg(e)['responsePolicy']
    e.test(223,'Probar ambos límites de intentos y pistas','Se guardaron dos intentos sin pistas y veinte con tres ayudas y recomendación al décimo.',last['maxAttemptsPerItem']==20 and last['maxHelpDeliveries']==3 and last['recommendHelpAfterAttempts']==10)
    e.test(225,'Cambiar el comportamiento al agotar ayudas','Se verificó el paso de revisión continua con la última respuesta a revisión con contexto acumulado.',first['afterHelpLimit']=='KEEP_REVISING' and first['evidenceMode']=='LATEST_ONLY' and last['afterHelpLimit']=='REVIEW_AND_CONTINUE' and last['evidenceMode']=='CUMULATIVE')
    modal(e,act('crItemAttempts'))
    e.submit(attemptMode='CUSTOM',attempts=4)
    assert saved_item(e.save())['responsePolicyOverride']['maxAttemptsPerItem']==4
    modal(e,act('crItemAttempts'))
    e.submit(attemptMode='INHERIT')
    d=e.save()
    e.test(224,'Heredar o sobrescribir el límite de intentos','El límite específico de cuatro desapareció tras restaurar la herencia de veinte.',not saved_item(d).get('responsePolicyOverride') and d['config']['responsePolicy']['maxAttemptsPerItem']==20)

def puntajes(r):
    e=seeded(r,'puntuación')
    e.tab('Puntajes')
    e.click('@grEnable')
    d=e.save()
    e.test(226,'Activar puntuación por pregunta','El borrador conserva la política por pregunta y los intentos predeterminados.',d['config']['scoringPolicy']=='QUESTION_HELP_V1' and d['config']['responsePolicy']['maxAttemptsPerItem']>=2)
    for n in [0.0001,1000000,10]:
        modal(e,'@grBulkPoints')
        e.submit(points=n)
        items=[it for ph in savecfg(e)['phases'] for it in ph['items']]
        assert all(float(it['maxPoints'])==n for it in items)
    r.ok(227,'Dar valor común a las preguntas','Se verificaron ambos extremos permitidos y se restauraron diez puntos.')
    modal(e,'@grHelp')
    e.submit(mode='custom',penalty1=25,penalty2=15,penalty3=50)
    assert e.q('[name=penalty2]').first.get_attribute('aria-invalid')=='true'
    e.submit(penalty2=40,basis='HIGHEST_LEVEL')
    v=savecfg(e)['assessmentPolicyOverride']
    e.test(228,'Configurar descuentos crecientes','Se rechazó una secuencia decreciente y se guardaron factores de 100, 75, 60 y 50 %.',v['helpFactorsBps']==[10000,7500,6000,5000])

def programa(r):
    e=seeded(r,'programa')
    modal(e,'@crProgram')
    choices=e.q('#overlay [data-choice] input')
    for c in choices.all()[:10]:
        if not c.is_checked(): e.put(c,True)
    e.submit()
    cfg=savecfg(e)
    focus=cfg['curriculumFocus']
    e.test(204,'Elegir elementos del catálogo','El taller recuperado conserva las relaciones elegidas en el programa.',len([k for k,v in focus.items() if v])>=2)
    modal(e,act('crAlign'))
    e.click('#overlay [data-picker=copy]')
    e.submit()
    links=saved_item(e.save())['curriculum']
    e.test(205,'Copiar el programa a una pregunta','La primera pregunta recuperada contiene los elementos del programa del taller.',all(set(links.get(k,[]))>=set(v) for k,v in focus.items() if v))
    e.click('@crCoverage')
    for key in ['competencyIds','gap','repeat']:
        e.click(f'@crFilterCoverage[data-filter="{key}"]')
        assert e.q('.d7-filters [aria-pressed=true]').first.get_attribute('data-filter')==key
    r.ok(206,'Filtrar cobertura','Se seleccionaron competencias, vacíos y reiteraciones en la matriz.')

def idioma(r):
    e=seeded(r,'idioma')
    e.click('@crSettings')
    for lang in ['en','fr','pt','es']:
        e.put('#d7-settings [name=lang]',lang)
        assert e.val('#d7-settings [name=lang]')==lang
    e.test(170,'Alternar idioma del taller','Se eligieron inglés, francés, portugués y nuevamente español.',savecfg(e)['language']=='es')
    for mode,rigor,value in [('Automática','RIGOROUS',99),('Híbrida','STANDARD',75),('Híbrida','FORMATIVE',50)]:
        e.fields('#d7-settings ',evalMode=mode,rigorLevel=rigor,minConfidence=value)
        r.p.keyboard.press('Tab')
        c=savecfg(e)
        assert c['evalMode']==mode and c['rigorLevel']==rigor and c['minConfidence']==value
    r.ok(171,'Ajustar confianza y rigor','Se comprobaron los límites de 50 y 99 % y los tres niveles de rigor en el servidor.')

def plantilla(r):
    e=Editor(r,'plantilla')
    e.click('@crInsertPhaseTemplate')
    e.click('@crAddExample[data-pi="0"]')
    phases=savecfg(e)['phases']
    e.test(195,'Usar plantilla de inicio','Se guardaron tres fases y una pregunta de ejemplo adicional.',len(phases)==3 and len(phases[0]['items'])==2)

def agentes(r):
    e=seeded(r,'instrucciones')
    e.locate()
    e.click('@crStaticRead')
    text=e.q('[data-testid=student-reading]').first.inner_text()
    e.test(245,'Leer como estudiante','La lectura de la primera actividad no muestra la solución privada ni las otras preguntas.', 'x + 3' in text and 'x = 2' not in text and 'cuadrado' not in text)
    e.cancel()
    e.tab('Tutor')
    e.put('[data-in=crPrompt]','Haz preguntas breves para revisar la igualdad.')
    e.tab('Evaluador')
    e.put('[data-in=crEvalPrompt]','Revisa cada criterio antes de responder.')
    cfg=savecfg(e)
    e.test(244,'Personalizar instrucciones','El tutor y el evaluador conservaron instrucciones diferentes.',cfg['promptOverride'].startswith('Haz') and cfg['evalPromptOverride'].startswith('Revisa'))
