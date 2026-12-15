import test from 'node:test';
import assert from 'node:assert/strict';
import {validateConfiguration,assertNativeResult,assertOwnedDatabase} from './verify-scope-revision-postgres.mjs';
const env={CI:'true',GITHUB_ACTIONS:'true',RUNNER_TEMP:process.cwd(),TEST_DATABASE_URL:'postgres://catalyst_ci:synthetic-ci-database-password@127.0.0.1:5432/catalyst_test'};
const result=()=>({scopeRevisionNative:'passed',checkCount:8,checks:Array.from({length:8},(_,i)=>'actual distinct check '+i),actualPostgreSQL:true,actualOwnerAuthAndHttp:true,applicationPoolMaximum:2,distinctBackendPids:[123,456],externalNetworkRequests:0,forbiddenProviderWrites:0,schema:'0037_invoice_verified_credits',wholeCaseGradeChanged:false,providerVerified:false});
test('only exact disposable CI PostgreSQL profile passes; no real host, source or credential fallback',()=>{
  assert.equal(validateConfiguration(env,'linux').url.pathname,'/catalyst_test');
  for(const change of [{CI:'false'},{GITHUB_ACTIONS:'false'},{TEST_DATABASE_URL:env.TEST_DATABASE_URL.replace('127.0.0.1','private.postgres.database.azure.com')},{TEST_DATABASE_URL:env.TEST_DATABASE_URL.replace('/catalyst_test','/postgres')},{TEST_DATABASE_URL:env.TEST_DATABASE_URL+'?sslmode=disable'},{TEST_DATABASE_URL:env.TEST_DATABASE_URL.replace('catalyst_ci','other')},{TEST_DATABASE_URL:env.TEST_DATABASE_URL.replace('synthetic-ci-database-password','other')},{RUNNER_TEMP:''}])assert.throws(()=>validateConfiguration({...env,...change},'linux'));
  assert.throws(()=>validateConfiguration(env,'win32'));
});
test('exact eight real authenticated checks required with no skips, duplicate count or provider leakage',()=>{
  assertNativeResult(result());
  for(const change of [{checkCount:7},{checks:result().checks.slice(0,7)},{checks:Array(8).fill('duplicate fake check')},{actualPostgreSQL:false},{actualOwnerAuthAndHttp:false},{applicationPoolMaximum:3},{distinctBackendPids:[123,123]},{externalNetworkRequests:1},{forbiddenProviderWrites:1},{skipped:1},{failed:1},{providerVerified:true},{wholeCaseGradeChanged:true},{schema:'0036_other'}])assert.throws(()=>assertNativeResult({...result(),...change}));
});
test('drop requires exact UUID target, OID, owner, shared catalog marker and closed sessions',()=>{
  const expected={name:'scope_repair_'+ 'a'.repeat(32),oid:'123',owner:'catalyst_ci',marker:'owned-marker'};
  const actual={...expected,sessions:0};assertOwnedDatabase(actual,expected);
  for(const change of [{name:'catalyst_test'},{oid:'124'},{owner:'another'},{marker:null},{sessions:1}])assert.throws(()=>assertOwnedDatabase({...actual,...change},expected));
  assert.throws(()=>assertOwnedDatabase(actual,{...expected,name:'postgres'}));assert.throws(()=>assertOwnedDatabase(undefined,expected));
});
