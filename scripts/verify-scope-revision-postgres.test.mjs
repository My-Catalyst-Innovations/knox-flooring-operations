import test from 'node:test';
import assert from 'node:assert/strict';
import {validateConfiguration,assertNativeResult,assertOwnedDatabase,assertMigrationSource,safeDiagnosticCode} from './verify-scope-revision-postgres.mjs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const env={CI:'true',GITHUB_ACTIONS:'true',RUNNER_TEMP:process.cwd(),TEST_DATABASE_URL:'postgres://catalyst_ci:synthetic-ci-database-password@127.0.0.1:5432/catalyst_test'};
const result=()=>({scopeRevisionNative:'passed',checkCount:8,checks:Array.from({length:8},(_,i)=>'actual distinct check '+i),actualPostgreSQL:true,actualOwnerAuthAndHttp:true,applicationPoolMaximum:2,distinctBackendPids:[123,456],externalNetworkRequests:0,forbiddenProviderWrites:0,schema:'0037_invoice_verified_credits',wholeCaseGradeChanged:false,providerVerified:false});
test('strict migration pin accepts actual Git/Linux LF bytes and rejects Windows CRLF or changed source',()=>{
  const repo=fileURLToPath(new URL('../',import.meta.url));
  const canonical=execFileSync('git',['-c','safe.directory='+repo,'-C',repo,'show','HEAD:lib/db/scripts/migration-runner.mjs']);
  assert.equal(canonical.includes(Buffer.from([13,10])),false);
  assertMigrationSource(canonical);
  assert.throws(()=>assertMigrationSource(Buffer.from(canonical.toString().replaceAll('\n','\r\n'))));
  assert.throws(()=>assertMigrationSource(Buffer.concat([canonical,Buffer.from('// changed source\n')])));
});
test('preparation diagnostics use fixed codes and never echo raw credential-bearing failures',()=>{
  assert.equal(safeDiagnosticCode(Error('SCOPE_CI_MIGRATION_SOURCE_PIN')),'SCOPE_CI_MIGRATION_SOURCE_PIN');
  assert.equal(safeDiagnosticCode(Error('SCOPE_NATIVE_WORKFLOW_FAILED')),'SCOPE_NATIVE_WORKFLOW_FAILED');
  for(const message of ['postgresql://private:secret@example.invalid/source','SCOPE_CI_MIGRATION_SOURCE_PIN rawsecret','SQL select customer private notes'])assert.equal(safeDiagnosticCode(Error(message)),'SCOPE_CI_PREPARATION_FAILED');
});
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
