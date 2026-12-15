/** Portable CI-only synthetic additional-work workflow. Importing performs no work. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
// Exact LF bytes in Git and the independently verified Linux recovery artifact.
const migrationSha256 = 'e6cb7adaf9d6af17855544750fe075e099065b3b93b89b693fb79ea09ac933a9';
const sha = value => createHash('sha256').update(value).digest('hex');
const targetPattern = /^scope_repair_[a-f0-9]{32}$/;
export function assertMigrationSource(bytes) {
  if(sha(bytes)!==migrationSha256)throw Error('SCOPE_CI_MIGRATION_SOURCE_PIN');
}
export function safeDiagnosticCode(error) {
  const message=error?.message;
  return typeof message==='string'&&/^(SCOPE_CI_(MIGRATION_SOURCE_PIN|CREATE_OWNED_DATABASE|MIGRATE_FRESH_DATABASE|BUNDLE_INSTALLED_FIXTURE|VERIFY_AND_DROP_OWNED_DATABASE)|SCOPE_NATIVE_WORKFLOW_FAILED)$/.test(message)?message:'SCOPE_CI_PREPARATION_FAILED';
}
export function validateConfiguration(env, platform = process.platform) {
  assert.equal(platform, 'linux', 'CI wrapper is Linux only; use the managed D test owner on Windows');
  assert.equal(env.CI, 'true'); assert.equal(env.GITHUB_ACTIONS, 'true');
  const url = new URL(env.TEST_DATABASE_URL);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
  assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.port, '5432');
  assert.equal(url.pathname, '/catalyst_test'); assert.equal(url.username, 'catalyst_ci');
  assert.equal(url.password, 'synthetic-ci-database-password');
  assert.equal(url.search, ''); assert.equal(url.hash, '');
  assert.ok(env.RUNNER_TEMP && path.isAbsolute(env.RUNNER_TEMP), 'Explicit runner scratch is required');
  return { url, temporaryRoot: path.resolve(env.RUNNER_TEMP) };
}
export function assertNativeResult(result) {
  assert.equal(result.scopeRevisionNative, 'passed');
  assert.equal(result.checkCount, 8); assert.equal(result.checks?.length, 8);
  assert.equal(new Set(result.checks).size, 8);
  assert.ok(result.checks.every(x => typeof x === 'string' && x.length > 10));
  assert.equal(result.actualPostgreSQL, true); assert.equal(result.actualOwnerAuthAndHttp, true);
  assert.equal(result.applicationPoolMaximum, 2);
  assert.equal(new Set(result.distinctBackendPids).size, 2);
  assert.ok(result.distinctBackendPids.every(x => Number.isInteger(x) && x > 0));
  assert.equal(result.externalNetworkRequests, 0); assert.equal(result.forbiddenProviderWrites, 0);
  assert.equal(result.failed ?? 0, 0); assert.equal(result.skipped ?? 0, 0);
  assert.equal(result.schema, '0037_invoice_verified_credits');
  assert.equal(result.wholeCaseGradeChanged, false); assert.equal(result.providerVerified, false);
}
export function assertOwnedDatabase(actual, expected) {
  assert.match(expected.name, targetPattern);
  assert.match(String(expected.oid), /^[1-9][0-9]*$/);assert.equal(expected.owner,'catalyst_ci');
  assert.ok(actual && actual.name === expected.name && String(actual.oid) === String(expected.oid));
  assert.equal(actual.owner, expected.owner); assert.equal(actual.marker, expected.marker);
  assert.equal(Number(actual.sessions), 0, 'Owned child must close all database sessions before drop');
}
const identitySql = `SELECT d.datname name,d.oid::text oid,pg_get_userbyid(d.datdba) owner,
  shobj_description(d.oid,'pg_database') marker,
  (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname=d.datname) sessions
  FROM pg_database d WHERE d.datname=$1`;
function durable(file, value) {
  const fd=fs.openSync(file,'wx'); try { fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd); } finally {fs.closeSync(fd);}
}
export async function runScopeNativeCI(env = process.env) {
  const config=validateConfiguration(env), deadline=Date.now()+180000;
  const remaining=()=>{const ms=deadline-Date.now();assert.ok(ms>0,'Bounded scope CI deadline');return ms;};
  const require=createRequire(path.join(root,'artifacts/api-server/package.json'));
  const dbRequire=createRequire(path.join(root,'lib/db/package.json'));
  const {Client}=dbRequire('pg'), esbuild=require('esbuild');
  const migrationFile=path.join(root,'lib/db/scripts/migration-runner.mjs');
  assertMigrationSource(fs.readFileSync(migrationFile));
  const stat=fs.lstatSync(config.temporaryRoot);assert.ok(stat.isDirectory()&&!stat.isSymbolicLink());
  assert.equal(fs.realpathSync(config.temporaryRoot),config.temporaryRoot);
  const scratch=fs.mkdtempSync(path.join(config.temporaryRoot,'scope-revision-native-'));
  const name='scope_repair_'+randomUUID().replaceAll('-','');assert.match(name,targetPattern);
  const marker='catalyst-scope-ci:'+randomUUID(), target=new URL(config.url);target.protocol='postgresql:';target.pathname='/'+name;
  const safe=Object.fromEntries(Object.entries(env).filter(([k])=>/^(path|home|tmpdir|temp|tmp|systemroot)$/i.test(k)));
  const connect=async(url)=>{const client=new Client({connectionString:url.href,connectionTimeoutMillis:5000,query_timeout:10000});client.on('error',()=>{});await client.connect();return client;};
  let admin,client,owned,child,childClosed=true,passed=false,stage='create-owned-database',failureCode;
  const stdout=path.join(scratch,'scope.tap'),stderr=path.join(scratch,'scope.stderr');
  try {
    admin=await connect(config.url);
    assert.equal((await admin.query(identitySql,[name])).rowCount,0);
    await admin.query('CREATE DATABASE "'+name+'"');
    await admin.query('COMMENT ON DATABASE "'+name+'" IS \''+marker+'\'');
    const row=(await admin.query(identitySql,[name])).rows[0];
    owned={name,oid:row.oid,owner:row.owner,marker};assertOwnedDatabase(row,owned);
    await admin.end();admin=null;remaining();stage='migrate-fresh-database';
    const migration=await import(pathToFileURL(migrationFile).href);
    client=await connect(target);
    await migration.runMigrations(client,{migrations:await migration.loadMigrations(),expectedColumns:await migration.loadExpectedColumns(),expectedForeignKeys:await migration.loadExpectedForeignKeys()});
    assert.equal((await client.query('select id from catalyst_schema_migrations order by id desc limit 1')).rows[0].id,'0037_invoice_verified_credits');
    await client.end();client=null;remaining();stage='bundle-installed-fixture';
    const output=path.join(scratch,'scope-revision-workflow.mjs');
    const externals=Object.fromEntries(['argon2','pino','pino-http','pino-pretty'].map(n=>[n,require.resolve(n)]));
    try {await esbuild.build({entryPoints:[path.join(root,'artifacts/api-server/test-support/scope-revision-workflow.ts')],outfile:output,bundle:true,platform:'node',format:'esm',logLevel:'silent',external:['pg-native','argon2','pino','pino-http','pino-pretty'],plugins:[{name:'qualified-installed-externals',setup(build){build.onResolve({filter:/^(argon2|pino|pino-http|pino-pretty)$/},args=>({path:pathToFileURL(externals[args.path]).href,external:true}));}}],banner:{js:'import {createRequire as fixtureRequire} from "node:module";globalThis.require=fixtureRequire('+JSON.stringify(path.join(root,'artifacts/api-server/package.json'))+');'}});}finally{esbuild.stop();}
    remaining();stage='actual-owner-workflow';
    const a=fs.openSync(stdout,'wx'),b=fs.openSync(stderr,'wx');let timeout,outputOpen=true;
    try {
      child=spawn(process.execPath,[output],{cwd:root,env:{...safe,DATABASE_URL:target.href,APP_BASE_URL:'http://127.0.0.1:64913',CATALYST_ISOLATED_TEST:'true',PLATFORM_ENABLED:'false',NODE_ENV:'production',DEMO_MODE:'false',DEMO_ACCESS_ENABLED:'false',BACKGROUND_WORKERS_ENABLED:'false',QUICKBOOKS_ENCRYPTION_KEY:'Synthetic-'+randomUUID(),LOG_LEVEL:'silent'},stdio:['ignore','pipe','pipe']});childClosed=false;
      const code=await new Promise((resolve,reject)=>{
        let bytes=0;
        for(const [stream,fd]of [[child.stdout,a],[child.stderr,b]])stream.on('data',chunk=>{if(!outputOpen)return;bytes+=chunk.length;if(bytes>4*1024**2){child.kill('SIGTERM');reject(Error('BOUND_NATIVE_OUTPUT'));}else fs.writeSync(fd,chunk);});
        child.once('error',reject);child.once('close',code=>{childClosed=true;resolve(code);});
        timeout=setTimeout(()=>{child.kill('SIGTERM');reject(Error('BOUND_NATIVE_WORKFLOW'));},remaining());
      });
      assert.equal(code,0,'Native workflow failed; retained synthetic diagnostics');
    } finally {clearTimeout(timeout);outputOpen=false;fs.closeSync(a);fs.closeSync(b);}
    assert.ok(fs.statSync(stdout).size<=4*1024**2&&fs.statSync(stderr).size<=4*1024**2,'Bounded synthetic output');
    const lines=fs.readFileSync(stdout,'utf8').split(/\r?\n/).filter(x=>x.startsWith('{"scopeRevisionNative"'));
    assert.equal(lines.length,1);const result=JSON.parse(lines[0]);assertNativeResult(result);
    stage='verify-and-drop-owned-database';admin=await connect(config.url);
    assertOwnedDatabase((await admin.query(identitySql,[name])).rows[0],owned);
    durable(path.join(scratch,'native-proof.json'),{...result,applicationPoolMaximum:2,dedicatedFixtureControlConnections:1,migrationRunnerSha256:migrationSha256,runnerSha256:sha(fs.readFileSync(output)),stdoutSha256:sha(fs.readFileSync(stdout)),stderrSha256:sha(fs.readFileSync(stderr)),ownedDatabaseIdentityVerified:true});
    await admin.query('DROP DATABASE "'+name+'"');assert.equal((await admin.query(identitySql,[name])).rowCount,0);
    passed=true;console.log(JSON.stringify({scopeRevisionCi:'passed',checks:8,skipped:0,applicationPoolMaximum:2,dedicatedFixtureControlConnections:1,providerWrites:0,externalNetworkRequests:0,ownedDatabaseDropped:true}));
  } catch(error) {failureCode=stage==='actual-owner-workflow'?'SCOPE_NATIVE_WORKFLOW_FAILED':'SCOPE_CI_'+stage.toUpperCase().replaceAll('-','_');throw Error(failureCode);}
  finally {
    if(child&&!childClosed){const closed=new Promise(resolve=>child.once('exit',()=>{childClosed=true;resolve();}));child.kill('SIGTERM');await Promise.race([closed,new Promise(resolve=>setTimeout(resolve,5000))]);if(!childClosed){child.kill('SIGKILL');await Promise.race([closed,new Promise(resolve=>setTimeout(resolve,5000))]);}}
    await client?.end().catch(()=>{});await admin?.end().catch(()=>{});
    durable(path.join(scratch,'completion.json'),{status:passed?'PASSED_OWNED_DATABASE_DROPPED':'FAILED_HELD_UNTIL_DISPOSABLE_CI_SERVICE_END',stage,failureCode,childClosed,ownedDatabase:owned??null,rawProviderOrDatabaseCredentialsIncluded:false,wholeCaseGradeChanged:false});
  }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  assert.deepEqual(process.argv.slice(2),['--execute']);
  runScopeNativeCI().catch(error=>{console.error('SCOPE_NATIVE_CI_HELD '+safeDiagnosticCode(error));process.exitCode=1;});
}
