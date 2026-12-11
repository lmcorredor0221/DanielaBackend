import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { InstitutionalOutboxDispatcher } from '../dist/jobs/institutional-outbox-dispatcher.js';

const TEST_URL=process.env.TEST_DATABASE_URL;

test('el worker descubre tenants activos nuevos, conserva RLS y excluye notificaciones y tenants pausados',{timeout:180000},async()=>{
  assert.equal(new URL(TEST_URL).pathname,'/plataforma_test_disposable');
  await withTestDb(async(pool,{platformSchemaName})=>{
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const tenants=[{id:`outbox_a_${suffix}`,status:'ACTIVE'},{id:`outbox_b_${suffix}`,status:'ACTIVE'},{id:`outbox_c_${suffix}`,status:'SUSPENDED'}];
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      SELECT x.id,x.id,x.id,x.id||'.fixture.invalid',x.status,$1,$1 FROM jsonb_to_recordset($2::jsonb) AS x(id text,status text)`,[now,JSON.stringify(tenants)]);
    const events=tenants.flatMap(tenant=>[{id:`event_eval_${tenant.id}`,tenant:tenant.id,type:'evaluate_evidence'},
      {id:`event_notify_${tenant.id}`,tenant:tenant.id,type:'notify'}]);
    await pool.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
      SELECT x.id,x.tenant_id,x.event_type,'{}'::jsonb,'PENDING',$1
      FROM jsonb_to_recordset($2::jsonb) AS x(id text,tenant_id text,event_type text)`,[now,JSON.stringify(events.map(row=>({id:row.id,tenant_id:row.tenant,event_type:row.type})))]);
    const sent:any[]=[];
    const dispatcher=new InstitutionalOutboxDispatcher(pool,{async send(queue,data,options){sent.push({queue,data,options});return `job_${data.eventId}`;}},
      {controlSchema:platformSchemaName,eventTypes:['evaluate_evidence'],maxTenantsPerScan:2,batchSizePerTenant:10});
    assert.equal(await dispatcher.processBatch(),2);
    assert.deepEqual(sent.map(row=>row.data.tenantId).sort(),tenants.filter(row=>row.status==='ACTIVE').map(row=>row.id).sort());
    assert.ok(sent.every(row=>row.queue==='evaluate_evidence'));
    assert.ok(sent.every(row=>row.options.group.id===row.data.tenantId));
    assert.ok((await pool.query(`SELECT count(*)::int AS count FROM outbox_events WHERE event_type='evaluate_evidence' AND status='PUBLISHED'`)).rows[0].count===2);
    assert.ok((await pool.query(`SELECT count(*)::int AS count FROM outbox_events WHERE event_type='notify' AND status='PENDING'`)).rows[0].count===3);
    assert.ok((await pool.query(`SELECT count(*)::int AS count FROM outbox_events WHERE tenant_id=$1 AND status='PENDING'`,[tenants[2].id])).rows[0].count===2);

    const lateTenant=`outbox_z_${suffix}`;
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at) VALUES($1,$1,$1,$2,'ACTIVE',$3,$3)`,[lateTenant,`${lateTenant}.fixture.invalid`,now]);
    await pool.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at) VALUES($1,$2,'evaluate_evidence','{}','PENDING',$3)`,[`event_eval_${lateTenant}`,lateTenant,now]);
    assert.equal(await dispatcher.processBatch(),1,'un tenant agregado después del arranque se descubre sin configuración adicional');
    assert.equal(sent.at(-1).data.tenantId,lateTenant);

    const mailDispatcher = new InstitutionalOutboxDispatcher(pool, { async send(queue, data, options) {
      sent.push({ queue, data, options }); return `job_${data.eventId}`;
    } }, { controlSchema: platformSchemaName, eventTypes: ['notify'] });
    assert.equal(await mailDispatcher.processBatch(), 2, 'explicit notify dispatch discovers only active tenants');
    const notifications = sent.filter(row => row.queue === 'notify');
    assert.equal(notifications.length, 2);
    assert.ok(notifications.every(row => row.data.eventCreatedAt === now), 'cutoff uses persisted event creation time');
    assert.ok(notifications.every(row => row.options.group.id === row.data.tenantId));
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM outbox_events WHERE event_type='notify' AND status='PENDING'`)).rows[0].count, 1,
      'suspended tenant retains its pending notification');
  },{testUrl:TEST_URL});
});
