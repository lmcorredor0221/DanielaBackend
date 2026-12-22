"""Activate fresh accounts and redeem one-use grants without showing the credentials."""
from recorrido import *
import os, subprocess, secrets
node=Path(os.environ['LOCALAPPDATA'])/'Daniela/dependencies/node-v22.23.5-win-x64/node.exe'


def grant(r):
    result=subprocess.run([node,'scripts/ux/real/apoyo.cjs','invitaciones',r.actor],capture_output=True,check=True)
    invitations=json.loads(result.stdout)
    local,pilot=invitations['local'],invitations['pilot']
    print(r.actor,local['status'],pilot['status'],flush=True)
    if local['status']=='ISSUED':
        path='login?tenant=inst_andina&invitationId='+local['invitationId']+'&purpose=LOCAL_SETUP'
        r.goto(path,True)
        r.fill('input[name=token]',local['token'])
        password=secrets.token_urlsafe(24)+'e!08A'
        for name in ('password','confirmPassword'):
            r.fill(f'form[data-submit=localSetupRedeem] input[name={name}]',password)
        r.submit('localSetupRedeem')
        r.see('Contraseña configurada')
        assert not r.loc('#side').count() and 'invitationId' not in r.p.url
        assert any(e['op']=='POST' and 'invitations/redeem' in e['target'] and e['status']==200 for e in r.events)
        r.ok(7,'Activar cuenta local','Una invitación institucional de alta se canjeó una vez. Se confirmó la contraseña y se retiró el identificador de la URL.')
    if pilot['status']!='ISSUED':raise ValueError(pilot['status'])
    r.new()
    r.login()
    path='login?tenant=inst_andina&invitationId='+pilot['invitationId']+'&purpose=POC_LOGIN'
    r.goto(path,True)
    r.see('Ya hay una sesión iniciada')
    r.click('@pilotGrantCancel')
    r.wait('#side')
    r.goto(path,True)
    r.click('@pilotGrantSwitch')
    r.wait('form[data-submit=pilotGrantRedeem]')
    assert any(e['op']=='POST' and '/logout' in e['target'] and e['status']<300 for e in r.events)
    r.fill('form[data-submit=pilotGrantRedeem] input[name=email]',r.account['email'])
    r.fill('form[data-submit=pilotGrantRedeem] input[name=token]',pilot['token'])
    r.submit('pilotGrantRedeem')
    r.wait('#side')
    assert r.role in r.p.url and sum(e['op']=='POST' and 'pilot-grants/redeem' in e['target'] and e['status']<300 for e in r.events)==1
    r.ok(10,'Cancelar y confirmar el cambio de sesión','Cancelar mantuvo el menú. Tras confirmar el servidor cerró la sesión anterior y permitió otro acceso.')
    r.ok(9,'Canjear un pase de acceso temporal','Se abrió el área del rol previsto tras un único canje. El servidor respondió en el primer intento.')


if __name__=='__main__':
    execute('invitaciones',os.getenv('ROLES','D,E1,E2,E3').split(','),[grant])
