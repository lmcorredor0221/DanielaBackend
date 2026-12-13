import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { PedagogicalPolicyService } from '../src/application/pedagogical-policy.service.js';

const policy={profile:'INSTITUTIONAL_REVIEW',publication:{requireObservableCriterion:true,requireObjectiveOrCompetencyAlignment:false,requireApprovedInferredRelations:true},
  evaluation:{rule:'TEACHER_REVIEW',masteryRequiresExplicitEvidence:true},drafts:{allowIncomplete:true}};

test('PDM-POLICY-T01: las políticas se versionan con conflicto optimista y aprobación exclusiva', {timeout:180000}, async()=>{
  await withTestDb(async pool=>{
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const f={tenant:`pdm_pol_t_${suffix}`,user:`pdm_pol_u_${suffix}`,faculty:`pdm_pol_f_${suffix}`,subject:`pdm_pol_s_${suffix}`};
    await pool.query('INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3)',[f.tenant,`${f.tenant}.fixture.invalid`,now]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'admin','local','ACTIVE',$4)`,[f.user,f.tenant,`${f.user}@fixture.invalid`,now]);
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)',[f.faculty,f.tenant]);
    await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3)',[f.subject,f.tenant,f.faculty]);
    const service=new PedagogicalPolicyService(pool as any),scope={subjectId:f.subject,offeringId:null,scopeResolution:'LEGACY_TEMPLATE' as const};
    const draft=await service.saveDraft({tenantId:f.tenant,actorId:f.user,scope,expectedRevision:0,policy});
    assert.equal(draft.revision,1);assert.equal(draft.policy.status,'DRAFT');assert.equal(draft.policy.approvedById,null);
    await assert.rejects(service.saveDraft({tenantId:f.tenant,actorId:f.user,scope,expectedRevision:0,policy}),
      (error:any)=>error.code==='CURRICULUM_REVISION_CONFLICT'&&error.status===409);
    const approved=await service.publish({tenantId:f.tenant,actorId:f.user,scope,policyId:draft.policy.id,expectedRevision:1});
    assert.equal(approved.revision,2);assert.equal(approved.policy.status,'PUBLISHED');assert.equal(approved.policy.approvedById,f.user);
    const second=await service.saveDraft({tenantId:f.tenant,actorId:f.user,scope,expectedRevision:2,policy:{...policy,profile:'COMPETENCY_BASED'}});
    const secondPublished=await service.publish({tenantId:f.tenant,actorId:f.user,scope,policyId:second.policy.id,expectedRevision:3});
    assert.equal(secondPublished.policy.revision,2);
    const state=await service.get(f.tenant,scope);
    assert.equal(state.revision,4);
    assert.deepEqual(state.versions.map(row=>row.status),['PUBLISHED','RETIRED']);
    assert.equal((state.versions[0].policy as any).profile,'COMPETENCY_BASED');
    await assert.rejects(service.saveDraft({tenantId:f.tenant,actorId:f.user,scope,expectedRevision:4,policy:{...policy,publication:{requireObservableCriterion:'yes'}}}),
      (error:any)=>error.code==='PEDAGOGICAL_POLICY_INVALID'&&error.status===422);
  });
});
