from docente_base import *

def preparar(e,ii=0):
    if ii:e.locate(0,ii)
    modal(e,act('crItemAssessment',0,ii))
    e.fields(planEnabled=True,planPurpose='Transferir el procedimiento',planOperation='Comparar dos soluciones de una igualdad.',planRole='TRANSFER',planDifficulty='TRANSFER',
        planProduct='Solución exacta',planNew='Resolver la ecuación justificando el resultado.',planPreparationSupport='Utiliza una balanza.',planRationale='Se sabe cómo sumar.',planAssumed='Adición\nInversos',
        planScenario='Cuenta de dos personas.',planJustification='OPTIONAL',planSupport='NOT_REQUIRED',planProcedure='REQUIRED',planCriterion_0=True,planCriterion_1=True)
    e.click('@crAssessmentAdd')
    e.fields(planEvidenceUnits='ev_1 | Resultado y comprobación')
    e.page.keyboard.press('Tab')
    e.page.wait_for_timeout(180)
    e.click('@crAssessmentAdd')
    e.fields(r0_label='Despeje',r0_description='Obtiene el valor de la incógnita.',r0_criterion='crit1',r0_evidence_0=True,
        r1_label='Verificar',r1_description='Comprueba la igualdad por sustitución.',r1_criterion='crit2',r1_evidence_0=True,r1_demandRole='PROCEDURE',r1_kind='EVIDENCE',r1_rules='Sustituye en ambos miembros')
    if not e.q('[name=c1_label]').count():e.click('@crAssessmentComponentAdd')
    req=[e.val(f'#overlay [name=r{i}_id]') for i in range(2)]
    values={'c0_req_'+req[0]:True,'c1_req_'+req[1]:True}
    e.fields(c0_weight=50,c1_weight=50,c0_criterion='crit1',c1_criterion='crit2',c0_label='Despeje',c1_label='Verificar',c0_mathRole='RESULT',c1_mathRole='PROCESS',**values)
    if ii:
        e.put('#overlay [name^=contextDependency_]',True)
        e.put('#overlay [name=planPrerequisite_0]',True)

def evaluacion(r):
    e=seeded(r,'componentes')
    preparar(e)
    r.snap('D219-pesos')
    e.fields(r0_evidence='LITERAL_REQUIRED',r0_inference='SUPPORTED_AND_MARKED',r0_placement='SEPARATE_REQUIRED',r0_reuse='REQUIRE_DISTINCT',r0_absence='false',r0_minimum=2)
    e.fields(methodMode='RESTRICTED',methodAllowedMethods='Sustitución\nIgualación',methodExamples='Aislar la incógnita',guidance='Conserva la igualdad.')
    c=e.val('#overlay [name=c1_id]')
    for i,v in enumerate(['Identifica las operaciones.','Deshaz la suma.','Revisa el valor en los dos miembros.']):
        e.fields(**{f'g{i}_text':v,f'g{i}_target_'+c:True})
    e.submit()
    assert not e.vis('#overlay form'), r.text()[-260:]
    d=e.save()
    q=saved_item(d)
    a,p=q['assessmentSpec'],q['activityPlan']
    e.test(210,'Planificar una actividad de transferencia','La operación, el propósito y el producto se guardaron con dificultad de transferencia.',p['role']=='TRANSFER' and p['difficultyBand']=='TRANSFER' and p['purpose'].startswith('Transferir') and p['responseDemand']['product']=='Solución exacta')
    demand=p['responseDemand']
    e.test(211,'Distinguir demandas de respuesta','Quedaron justificación opcional, respaldo no requerido y procedimiento obligatorio.',[demand[k] for k in ['justification','support','procedure']]==['OPTIONAL','NOT_REQUIRED','REQUIRED'])
    prep=p['preparation']
    e.test(212,'Configurar preparación y operación','El servidor guardó el caso, dos saberes previos, aprendizaje, apoyo y motivo.',q['scenario'].startswith('Cuenta') and p['cognitiveOperation'].startswith('Comparar') and len(prep['assumedKnowledge'])==2 and all(prep[k] for k in ['newLearning','rationale','support']))
    components=a['componentScoring']['components']
    plan=p['scoringComponents']
    e.test(214,'Vincular logros a evidencias y criterios','Los dos logros mantienen criterio, función matemática, demanda y evidencia.', [row['mathRole'] for row in plan]==['RESULT','PROCESS'] and plan[1]['demandRole']=='PROCEDURE' and all(row['evidenceIds']==['ev_1'] for row in plan))
    req=a['requirements']
    e.test(217,'Configurar requisitos y reglas','El segundo requisito exige una evidencia de procedimiento con regla de sustitución.',req[1]['kind']=='EVIDENCE' and req[1]['rules'][0]['text'].startswith('Sustituye') and req[1]['criterionId']=='crit2')
    b=req[0]['behavior']
    e.test(218,'Asociar comportamiento por requisito','Se verificaron evidencia literal, inferencia marcada, ubicación separada, distinción y mínimo de dos.',b['evidencePolicy']=='LITERAL_REQUIRED' and b['inference']=='SUPPORTED_AND_MARKED' and b['evidencePlacement']=='SEPARATE_REQUIRED' and b['minimumDistinctEvidence']==2 and b['evidenceReuse']=='REQUIRE_DISTINCT')
    e.test(219,'Conciliar las dos tarjetas de calificación','Dos pesos de 50 % persistieron tanto en evaluación como en el plan y cada requisito se vinculó una sola vez.',len(plan)==len(components)==2 and all(row['weightBps']==plan[i]['weightBps']==5000 and row['id']==plan[i]['id'] and row['requirementIds']==[req[i]['id']] for i,row in enumerate(components)))
    m=a['methodPolicy']
    e.test(220,'Restringir métodos','Se guardaron sustitución e igualación como métodos y un ejemplo separado.',m['mode']=='RESTRICTED' and len(m['allowedMethods'])==2 and len(m['examples'])==1)
    e.test(221,'Vincular pistas a un componente','La guía y tres pistas están guardadas y asignadas al componente de verificación.',len(a['supportHints'])==3 and all(h['targetComponentIds']==[c] for h in a['supportHints']) and a['supportGuidance'].startswith('Conserva'))
    preparar(e,1)
    e.submit()
    q2=saved_item(e.save(),0,1)
    e.test(213,'Asociar contexto y prerrequisito','La segunda pregunta conserva el enlace con la primera y el prerrequisito pedagógico.',q['id'] in q2['contextDependencyIds'] and p['activityId'] in q2['activityPlan']['prerequisiteActivityIds'])
    e.locate()
    modal(e,act('crItemAssessment'))
    e.submit(responseType='STRUCTURED_ROWS',rows='Inicio\nFinal',columns='Expresión, Razón')
    assert len(saved_item(e.save())['assessmentSpec']['responseFormat']['rows'])==2
    modal(e,act('crItemAssessment'))
    e.submit(responseType='CHOICE_WITH_REASON',options='Igual, Distinto')
    e.test(215,'Alternar el formato de respuesta','La tabla de dos filas se cambió por dos alternativas con justificación.',len(saved_item(e.save())['assessmentSpec']['options'])==2)

def requisitos(r):
    e=seeded(r,'requisitos')
    modal(e,'@crAssessmentDefaults')
    e.submit(evidencePolicy='LITERAL_REQUIRED',inference='EXPLICIT_ONLY',placement='SEPARATE_REQUIRED',reuse='REQUIRE_DISTINCT',absence='true',minimum=6,rules='Conservar las unidades\nRevisar los dos lados',guidance='Consulta el enunciado.')
    v=savecfg(e)['assessmentDefaults']
    b=v['behavior']
    e.test(209,'Definir reglas generales','Persistieron literalidad, mínimo de seis, ausencia expresa, dos reglas y orientación.',b['minimumDistinctEvidence']==6 and b['allowExplicitAbsence'] and b['evidencePolicy']=='LITERAL_REQUIRED' and len(v['rules'])==2 and v['supportGuidance'].startswith('Consulta'))
    preparar(e)
    e.click('@crAssessmentMove[data-i="1"][data-delta="-1"]')
    assert e.val('#overlay [name=r0_label]')=='Verificar'
    e.click('@crAssessmentRemove[data-i="1"]')
    e.confirm()
    e.test(216,'Cambiar el orden y confirmar el retiro de requisitos','Tras invertir el orden se retiró uno y se conservó Verificar.',not e.q('[name=r1_label]').count() and e.val('#overlay [name=r0_label]')=='Verificar')
