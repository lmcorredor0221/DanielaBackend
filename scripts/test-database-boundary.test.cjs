const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
test('API pool rejects demo before connecting even in a directly invoked source test',()=>{
  const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',
    "import {getDbPool} from './apps/api/src/db/pool.ts'; try{getDbPool();process.exitCode=42;}catch(e){if(e.code!=='UNSAFE_TEST_DATABASE')throw e;}"],{
    env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,NODE_OPTIONS:process.env.NODE_OPTIONS,NODE_ENV:'test',DATABASE_URL:'postgres://unused:unused@127.0.0.1:5432/plataforma_pedagogica',IS_DISPOSABLE_TEST_DB:'true'},encoding:'utf8',windowsHide:true});
  assert.equal(child.status,0,child.stderr||'Unsafe pool was accepted');
});
test('disposable guard rejects encoded working DB and connection overrides',()=>{
  const {isDisposableDatabase}=require('./exec/test-environment.cjs');
  const old=process.env.IS_DISPOSABLE_TEST_DB;process.env.IS_DISPOSABLE_TEST_DB='true';
  try{
    assert.equal(isDisposableDatabase('postgres://a:b@localhost/plataforma%5fpedagogica'),false);
    assert.equal(isDisposableDatabase('postgres://a:b@localhost/app_test?database=plataforma_pedagogica'),false);
    assert.equal(isDisposableDatabase('postgres://a:b@db:5432/production_db'),false,
      'la bandera del lanzador no debe aprobar un nombre de producción ajeno al patrón desechable');
    assert.equal(isDisposableDatabase('postgres://a:b@localhost/app_test?options=-c%20search_path%3Dtest_123_abcd,public'),true,
      'el arnés admite el search_path acotado de un esquema temporal');
    assert.equal(isDisposableDatabase('postgres://a:b@localhost/app_test?options=-c%20search_path%3Dpublic'),false,
      'el arnés no admite ampliar el search_path al esquema público sin aislamiento temporal');
  }finally{if(old===undefined)delete process.env.IS_DISPOSABLE_TEST_DB;else process.env.IS_DISPOSABLE_TEST_DB=old;}
});
