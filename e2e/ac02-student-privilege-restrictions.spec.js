import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';

test.describe('AC-02 Estudiante intenta publicar, ver config de IA o leer sesión ajena ⇒ 403/404', () => {
  let harness;
  let tokens;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    tokens = await harness.createTokens('inst_andina');
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('Estudiante carga su marca institucional sin configuración administrativa ni datos de otro tenant', async ({ request }) => {
    await harness.pool.query('UPDATE tenants SET branding=$1,regional=$2 WHERE id=$3', [
      JSON.stringify({color:'#315ee8',tagline:'Marca del estudiante',langs:['es'],uiLang:'es',internalOnly:'no-exponer'}),
      JSON.stringify({locale:'es-CO',timezone:'America/Bogota',lms:{secret:'no-exponer'}}), 'inst_andina'
    ]);
    const headers={Authorization:`Bearer ${tokens.estudiante}`,Accept:'application/json'};
    const res=await request.get(`${harness.apiUrl}/api/v1/settings/branding`,{headers});
    expect(res.status()).toBe(200);
    const body=await res.json();
    expect(body.settings.branding).toEqual({color:'#315ee8',tagline:'Marca del estudiante',langs:['es'],uiLang:'es'});
    expect(body.settings.regional).toEqual({locale:'es-CO',timezone:'America/Bogota'});
    expect(body.settings).not.toHaveProperty('controlVersion');
    expect(body.settings).not.toHaveProperty('domain');
    expect(JSON.stringify(body)).not.toContain('no-exponer');
    const otherTokens=await harness.createTokens('branding_other_tenant');
    const other=await request.get(`${harness.apiUrl}/api/v1/settings/branding`,{
      headers:{Authorization:`Bearer ${otherTokens.estudiante}`}
    });
    expect(other.status()).toBe(200);
    expect((await other.json()).settings.name).not.toBe(body.settings.name);
    const admin=await request.get(`${harness.apiUrl}/api/v1/settings/branding`,{
      headers:{Authorization:`Bearer ${tokens.admin}`}
    });
    expect(admin.status()).toBe(200);
    expect((await admin.json()).settings).toHaveProperty('controlVersion');
    const anonymous=await request.get(`${harness.apiUrl}/api/v1/settings/branding`);
    expect(anonymous.status()).toBe(401);
    const spoof=await request.get(`${harness.apiUrl}/api/v1/settings/branding?tenantId=inst_rival`,{headers});
    expect(spoof.status()).toBe(200);
    expect((await spoof.json()).settings).toEqual(body.settings);
    const denied=await request.put(`${harness.apiUrl}/api/v1/settings/branding`,{
      headers,data:{expectedVersion:1,name:'No autorizado'}
    });
    expect(denied.status()).toBe(403);
  });

  test('Estudiante intentando acceder a config de IA responde 403 Forbidden', async ({ request }) => {
    const res = await request.get(`${harness.apiUrl}/api/v1/ai/config`, {
      headers: {
        Authorization: `Bearer ${tokens.estudiante}`,
        Accept: 'application/json'
      }
    });
    expect([403, 404]).toContain(res.status());
  });

  test('Estudiante intentando publicar taller responde 403 Forbidden', async ({ request }) => {
    const res = await request.post(`${harness.apiUrl}/api/v1/authoring/publish`, {
      headers: {
        Authorization: `Bearer ${tokens.estudiante}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      data: {
        draftId: 'draft_test_123'
      }
    });
    expect([403, 404]).toContain(res.status());
  });

  test('Estudiante intentando leer sesión ajena responde 403 o 404', async ({ request }) => {
    const res = await request.get(`${harness.apiUrl}/api/v1/tutor/sessions/ses_alien_999`, {
      headers: {
        Authorization: `Bearer ${tokens.estudiante}`,
        Accept: 'application/json'
      }
    });
    expect([403, 404]).toContain(res.status());
  });
});
