from recorrido import execute

def notice(r):
    r.login(True)
    r.tab('notifs')
    r.wait('@notifMail')
    initial=r.p.locator('[data-read=false]').count()
    assert initial>=2
    r.click('#nf-tab-unread')
    r.wait('@notifRead')
    r.ok(23,'Consultar bandeja y filtrar','El filtro conserva solo avisos sin leer.')
    r.click('@notifMail')
    r.wait('@modalClose')
    r.see("Practica la igualdad")
    r.ok(24,'Consultar detalle de un aviso','Se muestra el detalle del mensaje de la propia cuenta.')
    r.click('@modalClose')
    r.click('@notifRead')
    r.p.locator('[data-read=false]').nth(initial-1).wait_for(state='hidden')
    r.click('@notifAll',400)
    r.see('No hay notificaciones')
    r.p.reload(wait_until='networkidle')
    r.click('#nf-tab-all')
    r.wait('@notifOpen')
    assert r.p.locator('[data-read=true]').count()>=initial
    assert not r.p.locator('[data-read=false]').count()
    r.ok(25,'Marcar uno y el resto como leídos','Tras actualizar los tres avisos conservan lectura en el servidor.')
    r.click('@notifOpen')
    dest='sections' if r.actor=='D' else 'subjects'
    r.p.wait_for_url('**/#/'+r.role+'/'+dest)
    r.ok(26,'Seguir enlace del aviso','El aviso abre el destino autorizado '+dest+'.')
    r.click('@logout')
    r.wait('@loginManualMode')
    assert not r.loc('#side').count()
    r.ok(16,'Salir de la sesión','Tras salir se retiró el menú del perfil.')


def guidance(r):
    r.login()
    r.click('#top summary')
    r.wait('@toggleHelpMode')
    r.ok(15,'Examinar orientación','Ayuda ofrece recorrido, guía y ficha contextual.')
    r.click('@toggleHelpMode')
    assert r.p.locator('[data-act=toggleHelpMode]').first.get_attribute('aria-pressed')=='true'
    r.p.locator('#side button').first.focus()
    r.p.wait_for_timeout(550)
    r.ok(19,'Activar explicación contextual','El botón cambia de estado y permite enfocar el menú.')
    if not r.loc('@openTour').count():r.click('#top summary')
    r.click('@toggleHelpMode')
    r.click('@toggleBanner')
    r.wait('#ctx-banner.compact')
    r.click('@toggleBanner')
    r.wait('#ctx-banner:not(.compact)')
    r.ok(20,'Compactar y recuperar ruta guiada','La guía vuelve a desplegarse con la etapa seleccionada.')
    r.tab('guide')
    r.click('#gdt-tab-gloss')
    r.see('Glosario oficial')
    assert r.p.locator('main table tbody tr').count()==17
    r.ok(22,'Leer glosario','Se presentan los 17 términos y sus definiciones.')
    r.click('#gdt-tab-my')
    dest=r.loc('main .list a[data-go]').get_attribute('data-go')
    r.click('main .list a[data-go]')
    assert dest in r.p.url
    r.ok(21,'Abrir una etapa de la guía','La acción de la guía dirige a '+dest+'.')
    r.click('#top summary')
    r.click('@openTour')
    r.click(r.p.get_by_text('Iniciar recorrido interactivo',exact=False).first)
    r.click('@tourNext',360)
    r.click('@tourPrev',360)
    r.wait('@tourEnd')
    r.click('@tourEnd')
    assert not r.loc('.tour-card').count()
    r.ok(18,'Avanzar, retroceder y cerrar tour','Se volvió al paso inicial y se cerró el recorrido.')


def mobile(r):
    r.login()
    r.p.set_viewport_size({"width":390,"height":844})
    r.p.wait_for_timeout(440)
    r.click("#menubtn")
    r.wait("#side.open")
    r.p.keyboard.press("Escape")
    r.p.wait_for_timeout(300)
    assert r.p.evaluate("document.activeElement.id==='menubtn'")
    r.ok(13,'Alternar menú','Escape cerró el menú y devolvió el foco al botón de apertura.')
    link=r.p.locator('#bottom a').nth(1)
    dest=link.get_attribute('data-go')
    r.click(link)
    assert dest in r.p.url
    r.ok(12,'Navegar mediante barra móvil','Se abrió '+dest+' con un enlace del rol actual.')


if __name__ == '__main__':
    import os
    execute('acceso',os.getenv('ROLES','D,E1,E2,E3').split(','),[notice,guidance,mobile])
