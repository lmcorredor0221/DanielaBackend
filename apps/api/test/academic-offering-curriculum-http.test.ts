import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';

const TEST_URL=process.env.TEST_DATABASE_URL;
const id=(prefix:string,suffix:string)=>`${prefix}_${suffix}`;

test('HA04b-T01: catálogo e importación curricular respetan tenant, materia, oferta, modo y retiro lógico',{timeout:180000},async()=>{
  assert.equal(process.env.TEST_DATABASE_URL,TEST_URL);
  assert.equal(process.env.DATABASE_URL,TEST_URL);
  const original={NODE_ENV:process.env.NODE_ENV,DATABASE_URL:process.env.DATABASE_URL,TEST_DATABASE_URL:process.env.TEST_DATABASE_URL,AUTH_MODE:process.env.AUTH_MODE,APP_DATABASE_URL:process.env.APP_DATABASE_URL};
  await withTestDb(async(ownerPool,{schemaName,testUrl})=>{
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const f={tenant:`ha04b_t_${suffix}`,otherTenant:`ha04b_ot_${suffix}`,teacher:`ha04b_d_${suffix}`,otherTeacher:`ha04b_od_${suffix}`,faculty:`ha04b_f_${suffix}`,otherFaculty:`ha04b_of_${suffix}`,subject:`ha04b_s_${suffix}`,otherSubject:`ha04b_os_${suffix}`,periodA:`ha04b_pa_${suffix}`,periodA2:`ha04b_pa2_${suffix}`,periodB:`ha04b_pb_${suffix}`,offerA:`ha04b_oa_${suffix}`,offerA2:`ha04b_oa2_${suffix}`,offerB:`ha04b_ob_${suffix}`,sectionA:`ha04b_seca_${suffix}`,sectionA2:`ha04b_seca2_${suffix}`,otherSection:`ha04b_secot_${suffix}`,legacyComp:`ha04b_lc_${suffix}`,legacyConcept:`ha04b_lcon_${suffix}`,compA:`ha04b_ca_${suffix}`,session:`ha04b_ses_${suffix}`};
    await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3),($4,$4,$4,$5,$3,$3)`,[f.tenant,`${f.tenant}.fixture.invalid`,now,f.otherTenant,`${f.otherTenant}.fixture.invalid`]);
    await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'docente','local','ACTIVE',$5),($4,$6,$7,$4,'docente','local','ACTIVE',$5)`,[f.teacher,f.tenant,`${f.teacher}@fixture.invalid`,f.otherTeacher,now,f.otherTenant,`${f.otherTeacher}@fixture.invalid`]);
    await ownerPool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1),($3,$4,$3,$3),($5,$6,$5,$5)`,[f.faculty,f.tenant,f.otherFaculty,f.otherTenant,`${f.faculty}_b`,f.tenant]);
    await ownerPool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,false,$6,$7),($3,$2,$3,false,$6,$7),($4,$5,$4,false,$6,$7)`,[f.periodA,f.tenant,f.periodA2,f.periodB,f.otherTenant,now,now+86400000]);
    await ownerPool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3),($4,$5,$6,$4,$4,3),($7,$8,$9,$7,$7,3)`,[f.subject,f.tenant,f.faculty,f.otherSubject,f.otherTenant,f.otherFaculty,`${f.subject}_b`,f.tenant,`${f.faculty}_b`]);
    await ownerPool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'PREPARING',1,$2),($3,'PREPARING',1,$2)`,[f.tenant,now,f.otherTenant]);
    await ownerPool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES($1,$2,$3,$4,'PREPARING',1,$5,$6,$6),($7,$2,$3,$8,'PREPARING',1,$5,$6,$6),($9,$10,$11,$12,'PREPARING',1,$13,$6,$6)`,[f.offerA,f.tenant,f.subject,f.periodA,f.teacher,now,f.offerA2,f.periodA2,f.offerB,f.otherTenant,f.otherSubject,f.periodB,f.otherTeacher]);
    await ownerPool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution) VALUES($1,$2,$3,'A',$4,'{}',$5,30,0,$6,'RESOLVED'),($7,$2,$3,'A2',$8,'{}',$5,30,0,$9,'RESOLVED'),($10,$11,$12,'B',$13,'{}',NULL,30,0,$14,'RESOLVED')`,[f.sectionA,f.tenant,f.subject,f.periodA,f.teacher,f.offerA,f.sectionA2,f.periodA2,f.offerA2,f.otherSection,f.otherTenant,f.otherSubject,f.periodB,f.offerB]);
    await ownerPool.query(`INSERT INTO competencies(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,'Plantilla legacy','Fixture'),($4,$5,$6,'Competencia A','Fixture')`,[f.legacyComp,f.tenant,f.subject,f.legacyConcept,f.tenant,f.subject]);
    await ownerPool.query(`INSERT INTO concepts(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,'Concepto legacy','Fixture')`,[f.legacyConcept,f.tenant,f.subject]);
    await ownerPool.query(`INSERT INTO auth_sessions(id,tenant_id,user_id,family_id,refresh_token_hash,user_agent,expires_at,revoked,created_at,last_used_at,auth_method,auth_policy_version) VALUES($1,$2,$3,$4,$5,'HA04b isolated HTTP test',$6,FALSE,$7,$7,'DEMO',1)`,[f.session,f.tenant,f.teacher,`fam_${suffix}`,crypto.randomBytes(32).toString('hex'),now+3600000,now]);

    await withAppRuntimeRole(testUrl,schemaName,async({databaseUrl})=>{
      const scopedUrl=new URL(testUrl);scopedUrl.searchParams.set('options',`-c search_path=${schemaName},public`);
      assert.notEqual(databaseUrl,testUrl,'el helper crea runtime role, pero el pool del API mantiene el usuario esperado del harness');
      process.env.NODE_ENV='test';process.env.TEST_DATABASE_URL=testUrl;process.env.DATABASE_URL=scopedUrl.href;process.env.AUTH_MODE='local';delete process.env.APP_DATABASE_URL;
      const [{app},{closeDbPool},{signAccessToken}]=await Promise.all([import('../dist/server.js'),import('../dist/db/pool.js'),import('../dist/security/tokens.js')]);
      const token=await signAccessToken({sub:f.teacher,tid:f.tenant,role:'docente',email:`${f.teacher}@fixture.invalid`,sid:f.session});
      const server=http.createServer(app);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
      const address=server.address();assert.ok(address&&typeof address!=='string');const base=`http://127.0.0.1:${address.port}/api/v1/academic`;
      const request=async(path:string,method='GET',body?:any)=>fetch(base+path,{method,headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
      const scoped=(offeringId:string,offeringMode='PREPARING')=>new URLSearchParams({offeringId,offeringMode}).toString();
      try{
        const listA=await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerA)}`);assert.equal(listA.status,200);assert.equal((await listA.json()).concepts.length,0);
        const listA2=await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerA2)}`);assert.equal(listA2.status,200);assert.equal((await listA2.json()).concepts.length,0);
        const missing=await request(`/subjects/${f.subject}/curriculum?offeringMode=PREPARING`);assert.equal(missing.status,409);
        const stale=await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerA,'ACTIVE')}`);assert.equal(stale.status,409);
        const foreign=await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerB)}`);assert.equal(foreign.status,404);
        const wrongSubject=await request(`/subjects/${f.otherSubject}/curriculum?${scoped(f.offerA)}`);assert.equal(wrongSubject.status,409);

        const createComp=await request(`/subjects/${f.subject}/curriculum/competencies`,'POST',{offeringId:f.offerA,offeringMode:'PREPARING',name:'Derivar en A',description:'A'});assert.equal(createComp.status,201);f.compA=(await createComp.json()).competency.id;
        const createConcept=await request(`/subjects/${f.subject}/curriculum/concepts`,'POST',{offeringId:f.offerA,offeringMode:'PREPARING',competencyIds:[f.compA],text:'Límite de A',description:'Concepto scoped'});assert.equal(createConcept.status,201);const conceptA=(await createConcept.json()).entry.id;
        const crossReference=await request(`/subjects/${f.subject}/curriculum/objectives`,'POST',{offeringId:f.offerA2,offeringMode:'PREPARING',competencyIds:[f.compA],text:'No cruzar'});assert.equal(crossReference.status,422);
        const createSecond=await request(`/subjects/${f.subject}/curriculum/concepts`,'POST',{offeringId:f.offerA,offeringMode:'PREPARING',competencyIds:[f.compA],text:'Retirar en cascada'});assert.equal(createSecond.status,201);const conceptCascade=(await createSecond.json()).entry.id;
        const badImport=await request(`/subjects/${f.subject}/curriculum/import/proposals`,'POST',{offeringId:f.offerA,offeringMode:'PREPARING',competencies:[],concepts:[],objectives:[{clientKey:'bad-objective',competencyRefs:[`existing:${f.legacyComp}`],text:'No cruzar legacy'}],criteria:[]});assert.equal(badImport.status,422);
        const goodImport=await request(`/subjects/${f.subject}/curriculum/import/proposals`,'POST',{offeringId:f.offerA,offeringMode:'PREPARING',competencies:[],concepts:[],objectives:[{clientKey:'objective-a',competencyRefs:[`existing:${f.compA}`],text:'Objetivo A'}],criteria:[]});assert.equal(goodImport.status,201);
        const onlyA=await request(`/competencies?subjectId=${f.subject}&${scoped(f.offerA)}`);assert.equal(onlyA.status,200);assert.deepEqual((await onlyA.json()).competencies.map((x:any)=>x.id),[f.compA]);
        const onlyA2=await request(`/competencies?subjectId=${f.subject}&${scoped(f.offerA2)}`);assert.equal(onlyA2.status,200);assert.deepEqual((await onlyA2.json()).competencies,[]);
        const scopeA={offeringId:f.offerA,offeringMode:'PREPARING'};
        const updateComp=await request(`/subjects/${f.subject}/curriculum/competencies/${f.compA}`,'PUT',{...scopeA,name:'Derivar revisado',description:'Descripción revisada'});
        assert.equal(updateComp.status,200);assert.equal((await updateComp.json()).competency.id,f.compA);
        const renamed=await request(`/competencies?subjectId=${f.subject}&${scoped(f.offerA)}`);
        assert.equal((await renamed.json()).competencies[0].name,'Derivar revisado');
        const targetResponse=await request(`/subjects/${f.subject}/curriculum/competencies`,'POST',{...scopeA,name:'Competencia destino'});
        assert.equal(targetResponse.status,201);const targetId=(await targetResponse.json()).competency.id;
        const secondOffering=await request(`/subjects/${f.subject}/curriculum/competencies`,'POST',{offeringId:f.offerA2,offeringMode:'PREPARING',name:'Otra edición'});
        assert.equal(secondOffering.status,201);const otherOfferingComp=(await secondOffering.json()).competency.id;
        const otherTenantComp=`foreign_${suffix}`,otherSubjectComp=`subject_${suffix}`;
        await ownerPool.query(`INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$2,$3,'Otro tenant'),($4,$5,$6,'Otra materia')`,[otherTenantComp,f.otherTenant,f.otherSubject,otherSubjectComp,f.tenant,`${f.subject}_b`]);
        const edits=[{kind:'concepts',id:conceptA,text:'Concepto revisado',description:'Nueva descripción'}];
        for(const kind of ['objectives','criteria']){
          const created=await request(`/subjects/${f.subject}/curriculum/${kind}`,'POST',{...scopeA,competencyIds:[f.compA],text:`Original ${kind}`});
          assert.equal(created.status,201);edits.push({kind,id:(await created.json()).entry.id,text:`Revisado ${kind}`,description:''});
        }
        for(const item of edits){
          const path=`/subjects/${f.subject}/curriculum/${item.kind}/${item.id}`;
          const currentRevision=(await (await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerA)}`)).json()).revision;
          const body={...scopeA,expectedRevision:currentRevision,competencyIds:[targetId],text:item.text,...(item.kind==='concepts'?{description:item.description}:{})};
          const edited=await request(path,'PUT',body);assert.equal(edited.status,200);assert.equal((await edited.json()).entry.id,item.id);
          body.expectedRevision+=1;
          for(const competencyId of [f.legacyComp,otherOfferingComp,otherTenantComp,otherSubjectComp]){
            assert.equal((await request(path,'PUT',{...body,competencyIds:[competencyId]})).status,422,'relation must remain inside the authorised curriculum');
          }
          assert.equal((await request(path,'PUT',{...body,offeringId:f.offerA2,competencyIds:[otherOfferingComp]})).status,404,'cannot edit an entry through another offering');
          assert.equal((await request(path,'PUT',{...body,offeringId:f.offerB})).status,404,'cannot access a foreign offering');
          assert.equal((await request(path,'PUT',{...body,offeringMode:'ACTIVE'})).status,409,'stale academic context');
          assert.equal((await request(path,'PUT',{...body,text:'   '})).status,400);
          assert.equal((await request(path,'PUT',{...body,id:'replacement-id'})).status,400,'identity is immutable');
        }
        const editedCatalog=await (await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerA)}`)).json();
        for(const item of edits){
          const rows=item.kind==='criteria'?editedCatalog.curriculumCriteria:editedCatalog[item.kind];
          const row=rows.find((x:any)=>x.id===item.id);
          assert.equal(row.text,item.text);assert.deepEqual(row.competencyIds,[targetId]);
          if(item.kind==='concepts')assert.equal(row.description,item.description);
        }
        const latestRevision=(await (await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerA)}`)).json()).revision;
        assert.equal((await request(`/subjects/${f.subject}/curriculum/criteria/${edits[2].id}`,'PUT',{...scopeA,expectedRevision:latestRevision,competencyIds:[targetId],text:'Inválido',minIndependent:0})).status,400);
        assert.equal((await request(`/subjects/${f.subject}/curriculum/concepts/${conceptA}`,'PUT',{...scopeA,expectedRevision:latestRevision,competencyIds:[targetId],text:'x'.repeat(256)})).status,422);
        assert.equal((await request(`/subjects/${f.subject}/curriculum/competencies/${f.compA}`,'PUT',{...scopeA,offeringId:f.offerA2,name:'Cruce'})).status,404);
        assert.equal((await request(`/subjects/${f.subject}/curriculum/competencies/${otherTenantComp}`,'PUT',{...scopeA,name:'Cruce'})).status,404);
        assert.equal((await request(`/subjects/${f.subject}_b/curriculum/competencies/${otherSubjectComp}`,'PUT',{...scopeA,name:'Cruce'})).status,409);
        const retireChild=await request(`/subjects/${f.subject}/curriculum/concepts/${conceptA}?${scoped(f.offerA)}`,'DELETE');assert.equal(retireChild.status,200);
        assert.equal((await request(`/subjects/${f.subject}/curriculum/concepts/${conceptA}`,'PUT',{...scopeA,expectedRevision:latestRevision,competencyIds:[targetId],text:'No resucitar'})).status,404);
        assert.equal((await request(`/subjects/${f.subject}/curriculum/competencies/${targetId}?${scoped(f.offerA)}`,'DELETE')).status,200);
        assert.equal((await request(`/subjects/${f.subject}/curriculum/competencies/${targetId}`,'PUT',{...scopeA,name:'No resucitar'})).status,404);
        const retireParent=await request(`/subjects/${f.subject}/curriculum/competencies/${f.compA}?${scoped(f.offerA)}`,'DELETE');assert.equal(retireParent.status,200);
        const hiddenA=await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerA)}`);assert.equal(hiddenA.status,200);const hiddenPayload=await hiddenA.json();
        assert.deepEqual(hiddenPayload.concepts.map((item:any)=>item.id),[conceptCascade],'retiring one competency removes its link but preserves the independently identified concept');
        assert.deepEqual(hiddenPayload.concepts[0].competencyIds,[]);
        assert.deepEqual(hiddenPayload.objectives.map((item:any)=>item.text).sort(),['Objetivo A','Revisado objectives']);
        assert.deepEqual(hiddenPayload.objectives.find((item:any)=>item.text==='Objetivo A').competencyIds,[],'an objective remains addressable after one optional link is retired');
        const persisted=await ownerPool.query(`SELECT (SELECT retired_at IS NOT NULL FROM competencies WHERE id=$1) AS parent_retired,(SELECT retired_at IS NOT NULL FROM concepts WHERE id=$2) AS child_retired,(SELECT retired_at IS NOT NULL FROM concepts WHERE id=$3) AS cascade_retired,(SELECT count(*)::int FROM concepts WHERE id=$2) AS row_preserved`,[f.compA,conceptA,conceptCascade]);
        assert.deepEqual(persisted.rows[0],{parent_retired:true,child_retired:true,cascade_retired:false,row_preserved:1});
        await ownerPool.query(`UPDATE academic_tenant_settings SET offering_mode='LEGACY',offering_revision=offering_revision+1 WHERE tenant_id=$1`,[f.tenant]);
        const legacy=await request(`/subjects/${f.subject}/curriculum?offeringMode=LEGACY`);assert.equal(legacy.status,200);const legacyPayload=await legacy.json();assert.equal(legacyPayload.concepts.length,1);assert.equal(legacyPayload.concepts[0].id,f.legacyConcept);
        const legacyRevision=(await (await request(`/subjects/${f.subject}/curriculum?offeringMode=LEGACY`)).json()).revision;
        const legacyUpdate=await request(`/subjects/${f.subject}/curriculum/concepts/${f.legacyConcept}`,'PUT',{offeringMode:'LEGACY',expectedRevision:legacyRevision,competencyIds:[f.legacyComp],text:'Legacy editado',description:'Conservado'});
        assert.equal(legacyUpdate.status,200);assert.equal((await legacyUpdate.json()).entry.id,f.legacyConcept);
        const teacherGlobal=await request('/competencies');assert.equal(teacherGlobal.status,409);
        await ownerPool.query(`UPDATE academic_tenant_settings SET offering_mode='ACTIVE',offering_revision=offering_revision+1 WHERE tenant_id=$1`,[f.tenant]);
        const activeWrongStatus=await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerA,'ACTIVE')}`);assert.equal(activeWrongStatus.status,409);
        await ownerPool.query(`UPDATE subject_offerings SET status='ACTIVE' WHERE tenant_id=$1 AND id=$2`,[f.tenant,f.offerA]);
        const activeRead=await request(`/subjects/${f.subject}/curriculum?${scoped(f.offerA,'ACTIVE')}`);assert.equal(activeRead.status,200);
        const preparingBlocked=await request(`/subjects/${f.subject}/curriculum/competencies`,'POST',{offeringId:f.offerA2,offeringMode:'ACTIVE',name:'No pasar en ACTIVE',description:''});assert.equal(preparingBlocked.status,409);
      }finally{
        await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
        await closeDbPool();
      }
    });
  },{testUrl:TEST_URL});
  for(const [key,value] of Object.entries(original)){if(value===undefined)delete (process.env as any)[key];else process.env[key]=value}
});
