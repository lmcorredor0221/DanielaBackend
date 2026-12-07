import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTestDb } from './helpers/db.js';

const TEST_URL='postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';
const migrationsDir=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../db/migrations');

test('migration 0023 preserves legacy tutor config, sources and messages under the default profile',{timeout:60000},async()=>{
  await withTestDb(async pool=>{
    const files=fs.readdirSync(migrationsDir).filter(name=>name.endsWith('.sql')&&name<'0023_subject_tutor_profiles.sql').sort();
    for(const file of files) await pool.query(fs.readFileSync(path.join(migrationsDir,file),'utf8'));
    const suffix=crypto.randomBytes(5).toString('hex'),tenant=`legacy_tenant_${suffix}`,teacher=`legacy_teacher_${suffix}`;
    const faculty=`legacy_faculty_${suffix}`,subject=`legacy_subject_${suffix}`,source=`legacy_source_${suffix}`,student=`legacy_student_${suffix}`;
    const legacyConfig={knowledgeMode:'STRICT_DOCS',knowledgeSourceIds:[source],objective:'Configuración anterior',language:'es',tutorRules:[]};
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,'fixture.invalid',1,1)`,[tenant]);
    for(const [id,role] of [[teacher,'docente'],[student,'estudiante']]) await pool.query(
      `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,$4,'local','ACTIVE',1)`,[id,tenant,`${id}@fixture.invalid`,role]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)`,[faculty,tenant]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,$1,'Legado',3,$4::jsonb)`,[subject,tenant,faculty,JSON.stringify(legacyConfig)]);
    await pool.query(`INSERT INTO knowledge_sources(id,tenant_id,subject_id,title,type,reference,verified) VALUES($1,$2,$3,'Guía heredada','Guía','legado',TRUE)`,[source,tenant,subject]);
    await pool.query(`INSERT INTO knowledge_chunks(id,tenant_id,source_id,chunk_index,title,content,token_count,created_at) VALUES($1,$2,$3,0,'Guía heredada','Texto de contenido heredado',6,10)`,[`chunk_${suffix}`,tenant,source]);
    await pool.query(`INSERT INTO subject_tutor_messages(id,tenant_id,subject_id,user_id,role,content,created_at) VALUES
      ($1,$2,$3,$4,'student','Mensaje histórico del estudiante',11),($5,$2,$3,$4,'assistant','Respuesta histórica de Daniela',12)`,
      [`msg_student_${suffix}`,tenant,subject,student,`msg_ai_${suffix}`]);

    await pool.query(fs.readFileSync(path.join(migrationsDir,'0023_subject_tutor_profiles.sql'),'utf8'));
    const profile=(await pool.query(`SELECT id,status,is_default,current_version_number FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2`,[tenant,subject])).rows[0];
    assert.equal(profile.status,'ACTIVE');assert.equal(profile.is_default,true);assert.equal(Number(profile.current_version_number),1);
    const version=(await pool.query(`SELECT config FROM subject_tutor_profile_versions WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 AND version_number=1`,[tenant,subject,profile.id])).rows[0];
    assert.deepEqual(version.config,legacyConfig);
    assert.equal((await pool.query(`SELECT tutor_profile_id FROM knowledge_sources WHERE tenant_id=$1 AND id=$2`,[tenant,source])).rows[0].tutor_profile_id,profile.id);
    const messages=(await pool.query(`SELECT conversation_id,role,content FROM subject_tutor_messages WHERE tenant_id=$1 AND subject_id=$2 ORDER BY created_at`,[tenant,subject])).rows;
    assert.equal(messages.length,2);assert.ok(messages[0].conversation_id);assert.equal(messages[0].conversation_id,messages[1].conversation_id);
    const conversation=(await pool.query(`SELECT profile_id,version_number,user_id FROM subject_tutor_conversations WHERE tenant_id=$1 AND id=$2`,[tenant,messages[0].conversation_id])).rows[0];
    assert.equal(conversation.profile_id,profile.id);assert.equal(Number(conversation.version_number),1);assert.equal(conversation.user_id,student);
  },{testUrl:TEST_URL,migrate:false});
});
