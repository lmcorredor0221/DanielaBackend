"""Asistencia local para D158. La lectura se inicia solo mediante un clic interactivo."""
from docente_base import *

def preparar158(r):
    r.authenticated=True
    e=Editor(r,'asociaciones','DOCUMENT')
    doc=r.folder/'Autoría-igualdad.md'
    doc.write_text("""# Igualdad y lectura de parábolas

Objetivo: Despejar la incógnita y verificar la igualdad por sustitución.
Fase 1. Relación entre la variable y su cuadrado.

Pregunta 1: Observa la gráfica de la parábola f(x) = x^2. ¿Para qué valor positivo de x se obtiene la igualdad f(x) = 4?
Referencia privada de evaluación: x = 2, ya que el cuadrado de dos es cuatro.
Gráfica A requerida: parábola de la función cuadrática indicada, con ejes x entre -3 y 3 e y entre -1 y 9 y paso 1. La curva muestra el vértice en el origen.

Criterio: vincular el dato leído en la curva con el valor sustituido en la igualdad.
""",encoding='utf8')
    e.q('#cr-pdf-file').first.set_input_files(str(doc))
    r.event('elegir documento para asociaciones',doc.name)
    assert e.vis('#overlay form [type=submit]')
    r.snap('D158-elegido')
    return e

def opciones158(e):
    e.r.wait('[data-testid=document-question-summary]')
    choices=e.q('#overlay :is([name^=graph_],[name^=reference_],[name^=confirm_],[name^=take_phase_])')
    return [(q.get_attribute('name'),q.locator('xpath=..').inner_text()[:190]) for q in choices.all()]

def confirmar158(e,link=None,reference=None,graph=None):
    r=e.r
    selected=[n for n in (link,reference,graph) if n]
    assert selected
    idx=selected[0].split('_')[1:3]
    assert all(v.split('_')[1:3]==idx for v in selected)
    pi,ii=idx
    for q in e.q('#overlay [name^=take_phase_]').all():
        e.put(q,q.get_attribute('name')==f'take_phase_{pi}_item_{ii}')
    if graph:e.click('[data-testid=document-inferred-details] details summary')
    for n in selected:e.put('[name="'+n+'"]',True)
    if e.vis('[name=selectSource]'):e.put('[name=selectSource]',False)
    r.snap('D158-eleccion')
    e.submit()
    r.wait('[data-testid=badge-provenance-extracted], [data-testid=question-card-0-0]')
    d=e.save()
    row=saved_item(d)
    if link:assert any(row.get('curriculum',{}).values()),row
    if reference:assert row.get('expectedSolution'),row
    if graph:assert row.get('supportPlan',{}).get('type')=='FUNCTION_GRAPH',row
    result='Se confirmaron y guardaron '+', '.join(v for k,v in [(link,'el vínculo curricular'),(reference,'la referencia privada'),(graph,'la gráfica de función')] if k)+'.'
    r.event('asociaciones verificadas',d['id'],seleccion=selected,revision=d['revision'])
    if link and reference and graph:r.ok(158,'Confirmar asociaciones del documento',result)
    else:r.snap('D158-parcial')
    return result
