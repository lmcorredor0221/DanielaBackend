"""Supplement the controlled E054 replay with real source-session progression."""
from recorrido import execute


def practica(r):
    r.login()
    r.click('[data-aid="asg_e2e_demo"][data-act=estOpenWs]',700)
    r.wait('#ses-in')
    r.snap('inicio')
    for i,answer in enumerate(['4','2 por 4 es 8. Al sustituir x por 4 se comprueba la igualdad.']):
        r.fill('#ses-in',answer)
        r.click('@sesSend',2000)
        r.snap('paso-'+str(i+1))
        if i==0:
            r.see('Pregunta 2 de 2')
            assert 'Comprobación' in r.text() and 'correcta' in r.text()
            r.ok(54,'Comprobar el avance de Despeje a Comprobación','La verificación matemática aceptó el valor 4 y presentó la pregunta 2 de 2.')
    if r.loc('@sesFinish').count():
        r.click('@sesFinish')
        r.submit('modalSubmit')
    r.p.wait_for_timeout(1600)
    r.snap('estado')
    r.see('Taller completado')
    r.p.reload(wait_until='networkidle')
    r.see('Taller completado')
    r.ok(62,'Consultar la entrega de la versión 1 tras recargar','El servidor conservó el taller completado de E3. Respuesta del tutor final de ensayo.','UI integrada · IA simulada')


if __name__=='__main__':
    execute('practica',['E3'],[practica])
