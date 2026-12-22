from docente_base import *

def referencia(r):
    e=seeded(r,'referencia')
    def ref(**d):
        modal(e,act('crItemReference'))
        e.submit(**d)
        assert not e.vis('#overlay form'),r.text()[-200:]
        return saved_item(e.save())
    q=ref(expectedSolution='x = 2 porque 2 + 3 = 5.',explanation='Conserva los dos miembros al operar.')
    e.test(229,'Redactar respuesta privada','La referencia y la explicación se recuperan por separado.',q['expectedSolution'].startswith('x = 2 porque') and q['explanation'].startswith('Conserva'))
    assert ref(mathVerificationMode='NONE')['mathVerificationPolicy']['verificationMode']=='NONE'
    assert not ref(mathVerificationMode='AUTO').get('mathVerificationPolicy')
    q=ref(mathVerificationMode='DETERMINISTIC',mathNormalizationMode='RULES_ONLY',kind='NUMERIC',expectedExpression='2')
    e.test(230,'Cambiar política de verificación','Se probaron desactivada, automática y determinística con reglas, sin usar transcripción asistida.',q['mathVerificationPolicy']['normalizationMode']=='RULES_ONLY')
    for kind,answer,source in [('EXPRESSION','2*x',''),('DERIVATIVE','2*x','x^2'),('INTEGRAL','x^2+C','2*x'),('EQUATION','x+3=5',''),('QUANTITY','2','')]:
        values=dict(kind=kind,expectedExpression=answer)
        if source: values['sourceExpression']=source
        if kind=='QUANTITY':values['unit']='kg'
        m=ref(**values)['mathVerification']
        assert m['kind']==kind and m['expectedExpression']==answer
    r.ok(231,'Comprobar las familias de referencia','Se guardaron número, expresión, derivada, integral, ecuación y cantidad.')
    for unit in ['km','kg','min','km/h','m/s^2']:
        assert ref(kind='QUANTITY',unit=unit)['mathVerification']['unit']==unit
    r.ok(233,'Cambiar unidad','Se verificaron cinco unidades en la lectura del borrador guardado.')
    modal(e,act('crItemReference'))
    e.submit(kind='EQUATION',expectedExpression='t+3=5',equationVariable='e')
    assert e.vis('#overlay form') and 'variable' in r.text()
    e.submit(equationVariable='t',excludedValues='0, 1/2')
    m=saved_item(e.save())['mathVerification']
    e.test(232,'Limitar dominio','La variable reservada fue rechazada. Se conservaron t y sus exclusiones.',m['variable']=='t' and m['excludedValues']==['0','1/2'])
    for mode,key in [('DECIMAL_PLACES','decimalPlaces'),('SIGNIFICANT_DIGITS','significantDigits')]:
        m=ref(kind='NUMERIC',expectedExpression='2',absoluteTolerance=0.01,relativeTolerance=0.1,numericPrecisionMode=mode,numericPrecision=2,roundingMode='HALF_EVEN')['mathVerification']['numericAcceptance']
        assert m[key]==2 and m['absoluteTolerance']==0.01 and m['relativeTolerance']==0.1 and m['roundingMode']=='HALF_EVEN'
    r.ok(234,'Configurar precisión numérica','Se verificaron decimales y cifras significativas, dos tolerancias y redondeo al par.')

def apoyo(e,typ):
    modal(e,act('crItemSupport')+':not([data-graph])')
    e.fields(supportMode='CUSTOM',supportType=typ)

def apoyos(r):
    e=seeded(r,'apoyos')
    title=dict(supportTitle='Compara las columnas',supportContent='Relaciona el dato con su fila.',supportAltText='Dos filas de valores de referencia')
    rows=dict(supportRows='Inicial\nFinal',supportColumns='Precio, Cantidad')
    apoyo(e,'TABLE')
    e.submit(**title,**rows,supportUsage='REQUIRED_INPUT',supportValues='2 | 4\n5')
    assert e.vis('#overlay form') and 'celda' in r.text()
    e.submit(supportValues='2 | 4\n5 | 9')
    p=saved_item(e.save())['supportPlan']
    e.test(238,'Construir tabla de datos','Primero se rechazó una fila incompleta. Se guardaron cuatro valores, filas, columnas y descripción.',p['values'][1][1]=='9' and p['rows'][1]=='Final' and p['columns'][1]=='Cantidad' and p['altText']==title['supportAltText'])
    e.test(237,'Mostrar datos imprescindibles desde el inicio','Marcar datos necesarios fijó la aparición inicial.',p['usage']=='REQUIRED_INPUT' and p['trigger']=='INITIAL')
    for typ in ['SEQUENCE','RESPONSE_ORGANIZER','ANALOGOUS_EXAMPLE','TEXT']:
        if typ!='SEQUENCE':
            apoyo(e,'TABLE')
            e.submit(**rows,supportValues='2 | 4\n5')
            assert e.vis('#overlay form') and 'celda' in r.text()
            e.submit(supportValues='2 | 4\n5 | 9')
            assert saved_item(e.save())['supportPlan']['values'][1][1]=='9'
        apoyo(e,typ)
        e.submit(supportUsage='SCAFFOLD',supportTrigger='WHEN_STUCK',supportRows=rows['supportRows'],**title)
        p=saved_item(e.save())['supportPlan']
        assert p['type']==typ and p['trigger']=='WHEN_STUCK' and not p.get('values') and not p.get('columns') and not p.get('numericAcceptance')
        r.event('cambio desde tabla',typ,resultado='Sin celdas, columnas ni tolerancias residuales')
    r.ok(236,'Alternar recurso de apoyo','Se verificaron tabla, secuencia, organizador, ejemplo análogo y texto en el borrador.')
    e.tab('Apoyos')
    modal(e,'@crPhaseSupport[data-pi="0"]')
    choices=e.q('#overlay [name=questionIds]')
    for i,c in enumerate(choices.all()):e.put(c,i==0)
    e.submit(supportType='TEXT',**title)
    d=e.save()
    assert d['config']['phases'][0]['supportPlan']['questionIds']==[saved_item(d)['id']]
    e.tab('Fases')
    for m in ['INHERIT','NONE']:
        modal(e,act('crItemSupport')+':not([data-graph])')
        e.submit(supportMode=m)
        q=saved_item(e.save())
        assert q['supportPlanMode']==m and not q.get('supportPlan')
    r.ok(235,'Delimitar apoyo de fase','Se guardó un destinatario. La pregunta puede heredar o desactivar el apoyo.')

def graficas(r):
    e=seeded(r,'gráficas')
    apoyo(e,'TABLE')
    e.submit(supportTitle='Registro de datos',supportRows='A\nB',supportColumns='x, y',supportValues='1 | 2\n2 | 3')
    assert saved_item(e.save())['supportPlan']['values'][0][0]=='1'
    apoyo(e,'FUNCTION_GRAPH')
    e.fields(graphCount='2',graphA='QUADRATIC',graphAltA='Parábola en el plano cartesiano.',graphB='SINE',graphAltB='Función periódica de amplitud constante.',graphTarget='B')
    assert e.val('[name=graphTarget]')=='B'
    r.snap('D240-destino')
    e.submit()
    plan=saved_item(e.save())['supportPlan']
    assert not plan.get('columns') and not plan.get('values') and not plan.get('rows')
    p=plan['graph']['panels']
    e.test(240,'Comparar dos paneles y elegir B','El control de destino quedó en B y se guardaron dos gráficas. Sin solicitar una generación.',[v['family'] for v in p]==['QUADRATIC','SINE'])
    modal(e,act('crEditItem'))
    e.submit(question='Estudia los cambios de la función para x > 0 y x ≤ 2.')
    for family in ['EXPONENTIAL','LOG','SINE','QUADRATIC']:
        apoyo(e,'FUNCTION_GRAPH')
        e.fields(graphCount=1,graphA=family,graphAltA='Gráfica de '+family+' en un intervalo acotado.',minA=0,maxA=2,minOpenA='open',graphA_x_step=1)
        key='base' if family=='LOG' else 'a'
        e.submit(**{'graphA_p_'+key:2})
        e.q('#overlay form').first.wait_for(state='hidden',timeout=5100)
        p=saved_item(e.save())['supportPlan']['graph']['panels'][0]
        assert p['family']==family and p['x']['step']==1 and p['parameters'][key]==2 and p['domain']['openMin'] and p['domain']['max']==2
    r.ok(241,'Parametrizar familias de curvas','Se verificaron cuatro familias, sus parámetros y el dominio (0, 2].')
