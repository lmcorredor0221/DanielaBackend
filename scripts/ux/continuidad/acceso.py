"""Shared access, navigation and notifications. The identity services are local fixtures only."""
import os
from recorrido import BASE, execute

SIM = 'UI simulada'
INV = 'login?tenant=inst_andina&invitationId=prueba-ux'
KEY = "z" * 43


def gateway(r, active=False, lost=False):
    session = {"current":active, "grants":0, "oidc":0}
    me = dict(id='cuenta_aula', name='Visitante '+r.actor, role=r.role, tenantId='inst_andina',
              email=r.account['email'])
    def fake(route, url):
        key = url.path.removeprefix('/api/v1/auth/')
        if key == '/oauth-return':
            session['current'] = True
            route.fulfill(status=302,headers={'location': BASE+'/'})
            return True
        if not url.path.startswith('/api/v1/auth/'):
            if key.startswith('/api/'):
                route.fulfill(json={})
                return True
            return False
        if key == 'me' and session["current"]:
            data = me
        elif key == 'access-context':
            data=dict(tenantId='inst_andina',name='Institución de ensayo',
                      methods=['LOCAL','OIDC','ADMIN_HANDOFF'],csrfToken='prueba')
        elif key == 'email/context':
            data=dict(csrfToken='prueba')
        elif key == 'email/request':
            session["channel"] = route.request.post_data_json["channel"]
            data=dict(flowId="prueba-ux")
        elif key in ('email/verify','email/verify-link'):
            session['verified']=key
            data=dict(contextId='contexto',csrfToken='prueba')
        elif key == 'email/memberships':
            data=dict(memberships=[dict(tenantId=x,tenantName=name,role=r.role,resources=[])
                for x,name in [('demo','Institución alterna'),('inst_andina','Aula principal')]])
        elif key == 'email/select':
            session["tenant"] = route.request.post_data_json["tenantId"]
            session['current'] = session['tenant']=='inst_andina'
            data=dict(user=me)
        elif key in ('oidc/start','oidc/link/start'):
            session['oidc'] += 1
            data=dict(authUrl=BASE+'/oauth-return')
        elif key == 'access-invitations/redeem':
            session['setup']=True
            data=dict(accepted=True,next='/login')
        elif key == 'pilot-grants/redeem':
            session['grants'] += 1
            if lost=='rejected':
                route.fulfill(status=400,json={'error':'Canje de ensayo denegado'})
                return True
            session['current']=True
            if lost:
                route.abort()
                return True
            data=dict(user=me)
        elif key == 'logout':
            session['current']=False
            data=dict(success=True)
        else:
            route.fulfill(status=401,json=dict(error="Sesión inactiva de ensayo"))
            return True
        route.fulfill(json=data)
        return True
    r.hook=fake
    return session


def mail(r):
    state=gateway(r)
    r.goto('login')
    r.fill('input[name=email]',r.account['email'])
    r.submit("emailAccessRequest")
    r.fill('input[name=otp]','12345678')
    r.submit('emailAccessVerify')
    r.see('Elige una institución')
    assert state['channel']=='EMAIL_OTP' and state['verified']=='email/verify'
    r.ok(1,"Ingreso por código de correo","Tras el código se ven las dos instituciones de ensayo.",SIM)
    r.click('input[value=inst_andina]')
    r.submit('emailAccessSelect')
    r.wait('#side')
    assert state["tenant"]=='inst_andina' and r.role in r.p.url
    r.ok(3,'Elegir institución verificada','Se abre el área del rol de la segunda institución seleccionada.',SIM)


def link(r):
    state=gateway(r)
    r.goto("login")
    r.fill('input[name=email]',r.account['email'])
    r.click("@emailAccessRequestLink")
    r.see('Revisa tu correo')
    r.goto('login?emailLinkFlowId=prueba-ux&emailLinkToken='+KEY,True)
    r.wait("@emailLinkContinue")
    assert not state['current'] and 'emailLinkToken' not in r.p.url
    r.click("@emailLinkContinue")
    r.click('input[value=inst_andina]')
    r.submit('emailAccessSelect')
    r.wait('#side')
    assert state['channel']=='EMAIL_LINK' and state['verified']=='email/verify-link'
    r.ok(2,'Confirmar enlace solicitado en el mismo navegador','El enlace se limpia, exige confirmación y abre el rol tras elegir sede.',SIM)


def invitation(r):
    state=gateway(r)
    r.goto(INV+'&purpose=LOCAL_SETUP')
    r.fill('input[name=token]', KEY)
    for name in ('password','confirmPassword'):
        r.fill(f'form[data-submit=localSetupRedeem] input[name={name}]','Ensayo-escuela-23!')
    r.submit('localSetupRedeem')
    r.see('Contraseña configurada')
    assert state['setup'] and not state['current'] and 'invitationId' not in r.p.url
    r.ok(7,'Configurar contraseña por invitación','Se confirma la activación sin iniciar sesión automáticamente.',SIM)


def sso(r):
    state=gateway(r)
    r.goto('login')
    r.click('@loginManualMode')
    r.fill('input[name=tenant]','inst_andina')
    r.submit('loginTenant')
    r.click('@loginGo')
    r.wait('#side')
    assert state['oidc']==1 and r.role in r.p.url
    r.ok(6,'Iniciar acceso institucional','Retorno del proveedor simulado al área del perfil correcto.',SIM)


def oidc(r):
    state=gateway(r)
    r.goto(INV+'&purpose=OIDC_LINK')
    r.fill('input[name=token]', KEY)
    r.submit('oidcInvitationStart')
    r.wait('#side')
    assert state['oidc']==1 and r.role in r.p.url
    r.ok(8,'Vincular invitación al proveedor','El canje inicia el proveedor simulado una vez y vuelve a la cuenta.',SIM)


def switch(r):
    state=gateway(r,active=True)
    r.goto(INV)
    r.see('Ya hay una sesión iniciada')
    r.click('@pilotGrantCancel')
    r.wait('#side')
    assert state['current']
    r.goto(INV,True)
    r.click('@pilotGrantSwitch')
    r.wait('form[data-submit=pilotGrantRedeem]')
    assert not state['current'] and not state['grants']
    r.ok(10,'Cancelar y confirmar cambio de sesión','Cancelar preservó el perfil. Confirmar cerró la cuenta anterior antes de canjear.',SIM)


def temporary(r):
    state=gateway(r,lost=True)
    r.goto(INV)
    r.fill('form[data-submit=pilotGrantRedeem] input[name=email]',r.account['email'])
    r.fill('form[data-submit=pilotGrantRedeem] input[name=token]',KEY)
    r.submit('pilotGrantRedeem')
    r.wait('@pilotGrantCheck')
    r.snap('confirmacion-incierta')
    r.click('@pilotGrantCheck')
    r.wait('#side')
    assert state['grants']==1 and r.role in r.p.url
    r.ok(9,'Recuperar acceso temporal sin duplicar canje','Tras perder la respuesta, se consultó la sesión. Un único canje.',SIM)


def pending(r):
    state=gateway(r,lost='rejected')
    original=r.hook
    waiting=[]
    def hold(route,url):
        if url.path.endswith('/pilot-grants/redeem'):
            waiting.append(route)
            return True
        return original(route,url)
    r.hook=hold
    r.goto(INV)
    r.fill('form[data-submit=pilotGrantRedeem] input[name=email]',r.account['email'])
    r.fill('form[data-submit=pilotGrantRedeem] input[name=token]',KEY)
    r.submit('pilotGrantRedeem')
    assert len(waiting)==1
    r.snap('canje-en-curso')
    disabled=r.loc('@loginChangeInstitution').is_disabled()
    waiting[0].fulfill(status=400,json={"error":"Código de prueba no vigente"})
    r.wait('@loginContextRetry')
    assert disabled and r.loc('@loginChangeInstitution').is_enabled()
    r.click('@loginChangeInstitution')
    if r.loc('@loginManualMode').count():
        r.click('@loginManualMode')
    r.wait('form[data-submit=loginTenant] [type=submit]:enabled')
    assert not state['current']
    r.snap('recuperar-institucion')


def rejected(r):
    state=gateway(r,lost='rejected')
    r.goto(INV)
    r.fill('form[data-submit=pilotGrantRedeem] input[name=email]',r.account['email'])
    r.fill('form[data-submit=pilotGrantRedeem] input[name=token]',KEY)
    r.submit('pilotGrantRedeem')
    r.wait('@loginContextRetry')
    assert not state['current'] and not r.loc('form[data-submit=pilotGrantRedeem]').count()
    r.snap('canje-denegado')
    r.click('@loginContextRetry')
    r.wait('form[data-submit=pilotGrantRedeem]')
    assert state['grants']==1 and r.loc('[name=token]').input_value()==''
    r.snap('contexto-renovado')


def retry(r):
    def down(route,url):
        if url.path.endswith('/auth/me'):
            route.fulfill(status=503,json={"error":"Fallo controlado de sesión."})
            return True
    r.hook=down
    r.goto('login')
    r.wait('@authRetry')
    r.snap("error-inicial")
    r.hook=None
    r.click('@authRetry',900)
    r.wait('input[name=email]')
    assert not r.loc('@authRetry').count()
    r.ok(11,'Reintentar inicio tras caída','Se retiró el aviso tras volver a consultar la sesión.', SIM)


def route_retry(r):
    def down(route,url):
        if url.path.endswith('role-manifest.json'):
            route.fulfill(status=503,json={})
            return True
    r.hook=down
    r.goto('login')
    r.click('@loginManualMode')
    r.fill('input[name=tenant]','inst_andina')
    r.submit('loginTenant')
    r.fill('input[name=email]',r.account['email'])
    r.fill('input[name=password]',r.account['password'])
    r.submit('loginLocal')
    r.wait('@routeViewsRetry')
    r.snap("error-vistas")
    r.hook=None
    if r.loc('@modalClose').count():
        r.click('@modalClose')
    r.click('@routeViewsRetry')
    r.wait('#side')
    assert r.role in r.p.url
    r.ok(14,'Recuperar vistas tras error','Se restablece el menú del rol tras un fallo inducido del manifiesto.',SIM)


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


if __name__=="__main__":
    execute("acceso",[os.environ.get('UX_ACTOR','E3')],
        [temporary,pending,rejected,notice,mail,link,invitation,sso,oidc,switch,retry,route_retry,guidance,mobile])
