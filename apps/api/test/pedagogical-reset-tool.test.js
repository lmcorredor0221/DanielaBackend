import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require=createRequire(import.meta.url);
const {refsIn,dependencyOrder}=require('../../../scripts/reset-andina-pedagogical.cjs');

test('scoped reset matches whole identifiers and rejects prefixes',()=>{
  assert.equal(refsIn({curriculum:{competencyId:'comp_123'}},['comp_123']),true);
  assert.equal(refsIn('snapshot comp_123 published',['comp_123']),true);
  assert.equal(refsIn({competencyId:'comp_1234'},['comp_123']),false);
  assert.equal(refsIn({tenant_id:'inst_andina'},['andina']),false);
});

test('scoped reset deletes FK children before parents',()=>{
  const metadata={
    pks:new Map([['curriculum_entities',['id']],['workshop_links',['id']]]),
    fks:[{parent_table:'curriculum_entities',child_table:'workshop_links',parent_columns:['id'],child_columns:['curriculum_id']}]
  };
  const targets=new Map([
    ['curriculum_entities',new Map([['["entity"]',{id:'entity'}]])],
    ['workshop_links',new Map([['["link"]',{id:'link',curriculum_id:'entity'}]])]
  ]);
  assert.deepEqual(dependencyOrder(targets,metadata).map(row=>row.table),['workshop_links','curriculum_entities']);
});
