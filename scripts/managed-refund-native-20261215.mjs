// Managed local release verification. Default PLAN creates no external roots/DB.
// This adapter reuses the shared owner; it does not copy dependencies or runtimes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdir,lstat,readFile,readdir,realpath,rm,statfs,open,rename} from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {spawn,execFileSync} from 'node:child_process';

const repo=path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const expectedRepo='C:\\Users\\Josh\\.codex\\worktrees\\works-qbo-refund-reconciliation-20261215\\knox-flooring-operations';
assert.equal(repo.toLowerCase(),expectedRepo.toLowerCase(),'Use this adapter only for its reviewed Flooring checkout');
const packet="C:/Projects/Catalyst Flooring/.local/testing-20261215/refund-managed-native";
const argv=process.argv.slice(2),planning=argv[0]==='--plan';
assert.ok(argv.length===2&&(planning?/^[a-f0-9]{40}$/.test(argv[1]):argv[0]==='--execute'&&/^[a-f0-9]{64}$/.test(argv[1])),'Require --plan exactHead or --execute exactReviewedPlanHash; no arbitrary skipped lane');
const planPath=path.join(packet,'refund-native-plan.json');
const expectedHead=planning?argv[1]:JSON.parse(fs.readFileSync(planPath,'utf8')).head;
const lab='D:/Catalyst Test Lab',activeRoot=path.join(lab,'active'),projectRoot=path.join(activeRoot,'flooring');
const roots={runRoot:path.join(projectRoot,'runs'),fixtureRoot:path.join(projectRoot,'fixtures'),runtimeRoot:path.join(lab,'runtimes')};
const pgBin='C:/Program Files/PostgreSQL/17/bin';
const volumeId='\\\\?\\Volume{f69a7aa3-0000-0000-0080-000000000000}\\';
const GiB=1024n**3n,budgets={free:20n*GiB,run:2n*GiB,project:5n*GiB,sharedActive:10n*GiB,runtime:10n*GiB};
const ownerPins={
 'C:/Projects/Accounting/tools/test-storage-lifecycle.mjs':'1281098f6110662b988f0b1793b6f496c9ae7d2fb656058645302c36111ecf7c',
 'C:/Projects/Accounting/tools/owned-postgres-test-storage.mjs':'71deea3c54a0cbc614424c79f695e984c3e01bf6684c6c281a6678a71b167e78',
 'C:/Projects/Accounting/tools/local-postgres-runtime.mjs':'6d7b04cde1496223ab7040d6e9b1dabab35e11a8c1c59f2dca88c50fa757e067',
};
const safeEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(key)));
const sha=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const command=(file,args,extra={})=>execFileSync(file,args,{env:safeEnv,windowsHide:true,stdio:'pipe',timeout:30000,...extra});
const git=args=>command('git',['-c','safe.directory=C:/Projects/Catalyst Flooring','-c','safe.directory='+repo.replaceAll('\\','/'),'-C',repo,...args]).toString().trim();
async function durableJson(destination,value){
 const temporary=destination+'.'+randomUUID()+'.tmp',handle=await open(temporary,'wx');
 try{await handle.writeFile(JSON.stringify(value,null,2)+'\n');await handle.sync();}finally{await handle.close();}
 await rename(temporary,destination);
}
async function exists(p){try{await lstat(p);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
async function checked(p){
 const absolute=path.resolve(p);assert.match(absolute,/^[A-Za-z]:[\\/]/);
 let current=absolute;
 for(;;){if(await exists(current)){const item=await lstat(current);assert.ok(item.isDirectory()&&!item.isSymbolicLink(),'No redirected test path');assert.equal((await realpath(current)).toLowerCase(),current.toLowerCase());}
  const parent=path.dirname(current);if(parent===current)break;current=parent;}
 return absolute;
}
async function measure(root,maximum=20n*GiB){
 if(!await exists(root))return 0n;await checked(root);const pending=[root];let bytes=0n,count=0;
 while(pending.length){const dir=pending.pop();let names;try{names=await readdir(dir);}catch(error){if(error.code==='ENOENT')continue;throw error;}for(const name of names){const full=path.join(dir,name);let item;try{item=await lstat(full);}catch(error){if(error.code==='ENOENT')continue;throw error;}
  assert.ok(++count<250000&&!item.isSymbolicLink(),'Scratch traversal refuses links/oversized trees');
  if(item.isDirectory())pending.push(full);else{assert.ok(item.isFile()&&item.nlink===1,'Scratch files must be independently owned');bytes+=BigInt(item.size);assert.ok(bytes<=maximum,'Scratch reservation exceeded');}
 }}return bytes;
}
async function media(){
 await checked('D:/');
 const shell='C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
 const result=JSON.parse(command(shell,['-NoProfile','-NonInteractive','-Command','Get-Volume -DriveLetter D | Select-Object DriveLetter,FileSystemLabel,UniqueId,FileSystem | ConvertTo-Json -Compress']).toString().replace(/^\uFEFF/,''));
 assert.equal(result.DriveLetter,'D');assert.equal(result.FileSystemLabel,'Seagate Portable Drive');assert.equal(result.UniqueId.toLowerCase(),volumeId.toLowerCase());assert.equal(result.FileSystem,'NTFS');
 return result;
}
async function capacity(runRoot,runDirectory){
 const volume=await statfs('D:/',{bigint:true}),free=volume.bavail*volume.bsize;
 assert.ok(free>=budgets.free,'External drive fell below 20GiB floor');
 const project=await measure(projectRoot,budgets.project),shared=await measure(activeRoot,budgets.sharedActive),runtime=await measure(roots.runtimeRoot,budgets.runtime);
 const run=(runRoot?await measure(runRoot,budgets.run):0n)+(runDirectory?await measure(runDirectory,budgets.run):0n);
 assert.ok(project<=budgets.project&&shared<=budgets.sharedActive&&runtime<=budgets.runtime&&run<=budgets.run);
 return {freeBytes:String(free),runBytes:String(run),projectBytes:String(project),sharedActiveBytes:String(shared),runtimeBytes:String(runtime),measuredAt:new Date().toISOString()};
}
for(const [file,pinned] of Object.entries(ownerPins))assert.equal(sha(file),pinned,'Shared storage owner changed; review it again');
assert.equal(git(['rev-parse','HEAD']),expectedHead,'Review a changed source head before this release run');
assert.equal(git(['status','--porcelain']),'','Release checkout must remain clean');
const identity=await media();
const available=await capacity();assert.ok(BigInt(available.freeBytes)>=budgets.free+budgets.run,'Need 20GiB reserve plus 2GiB run headroom');
const testConfig={path:'C:/Projects/Catalyst Flooring/.local/testing-20261215/refund-api-focused.config.mjs',sha256:sha('C:/Projects/Catalyst Flooring/.local/testing-20261215/refund-api-focused.config.mjs')};
const runtimeFiles=['initdb.exe','pg_ctl.exe','postgres.exe','pg_dump.exe','pg_restore.exe'].map(name=>({name,path:path.join(pgBin,name),sha256:sha(path.join(pgBin,name))}));
const applicationBundles=[]; // Targeted source-bundled fixtures; no deployment artifact qualification is claimed.
const sourceInputsPath=path.join(packet,'refund-source-inputs.json');
let sourceInputs;
if(planning){const files=git(['ls-files','-z']).split('\0').filter(Boolean).sort().map(input=>({path:input,sha256:sha(path.join(repo,input))}));assert.ok(files.length>1000);sourceInputs={head:expectedHead,files};await durableJson(sourceInputsPath,sourceInputs);}
else sourceInputs=JSON.parse(await readFile(sourceInputsPath,'utf8'));
assert.equal(sourceInputs.head,expectedHead);assert.ok(sourceInputs.files.length>1000);
for(const input of sourceInputs.files)assert.equal(sha(path.join(repo,input.path)),input.sha256,'Pinned source input changed');
const plan={schema:1,kind:'TARGETED_REFUND_NATIVE_PLAN',nativeMode:'schema38-preservation-plus-six-plus-ten',status:'PLAN_ONLY_NO_EXTERNAL_ROOT_OR_DATABASE_CREATED',source:repo,head:expectedHead,adapterSha256:sha(fileURLToPath(import.meta.url)),media:identity,activeRoot,projectRoot,...roots,
 budgets:Object.fromEntries(Object.entries(budgets).map(([name,value])=>[name,String(value)])),preflight:available,sharedOwnerPins:ownerPins,runtimeFiles,applicationBundles,testConfig,sourceInputs:{path:sourceInputsPath,sha256:sha(sourceInputsPath),inputFilesChecked:sourceInputs.files.length},
 scenario:'Existing Flooring fictional financial adapters; actual app/auth/HTTP/PG with synthetic GET-only provider. No copied real credentials or forced foreign fixture catalog.',
 sourceAndDependenciesCopied:false,runtimeInstalled:false,externalMissingBehavior:'FAIL_NO_C_FALLBACK',latestSchema:'0038_quickbooks_refund_reconciliation',
 nativeLanes:['schema38-preservation','invoice-settlement','refund-reconciliation'],nativeExpectedTests:{'schema38-preservation':1,'invoice-settlement':6,'refund-reconciliation':10},totalExpectedChecks:17,
 deadlines:{sublaneMilliseconds:180000,overallWorkMilliseconds:600000},includesNormalAndRecoveryBundles:false,
 scopeLimits:['Targeted native financial feature checks only; prior125/fullrelease acceptance is not inherited.','Source-bundled API fixtures do not qualify a published/hosted binary.','No genuine provider or whole-case grade claim.'],
 successfulData:'Stop positively, sync compact source/runtime/results, dispose only new successful owned PGDATA/tmp; retain reports/logs.',
 failedOrUnknownData:'FAILED_HELD; archive and verify custody before any failed data removal. Prior failed states untouched.',providerTransactions:0,cloudActions:0};
if(planning){await durableJson(planPath,plan);console.log(JSON.stringify(plan));process.exit(0);}
assert.equal(sha(planPath),argv[1],'Execute only the exact reviewed plan bytes');
const reviewedPlan=JSON.parse(await readFile(planPath,'utf8'));
for(const key of ['adapterSha256','head','media','activeRoot','projectRoot','runRoot','fixtureRoot','runtimeRoot','budgets','sharedOwnerPins','runtimeFiles','applicationBundles','sourceInputs','testConfig','nativeExpectedTests','nativeMode','deadlines'])
 assert.deepEqual(plan[key],reviewedPlan[key],'Reviewed storage plan/runtime changed: '+key);

// Only the reviewed execute path initializes explicitly named active directories.
for(const dir of [lab,activeRoot,projectRoot,roots.runRoot,roots.fixtureRoot,roots.runtimeRoot]){
 await checked(path.dirname(dir));await mkdir(dir,{recursive:false}).catch(error=>{if(error.code!=='EEXIST')throw error;});await checked(dir);
}
const marker=path.join(projectRoot,'flooring-test-lab-owner.json'),expectedMarker={schema:1,owner:'catalyst-flooring-local-tests',source:'C:\\Users\\Josh\\.codex\\worktrees\\works-qbo-quantity-policy\\knox-flooring-operations',volumeId,root:projectRoot};
if(await exists(marker))assert.deepEqual(JSON.parse(await readFile(marker,'utf8')),expectedMarker,'Active scratch ownership changed');
else throw new Error('Previously approved shared Flooring ownership marker is required; do not adopt or replace it');
process.env.SALY_TEST_RUN_ROOT=roots.runRoot;process.env.SALY_TEST_FIXTURE_ROOT=roots.fixtureRoot;process.env.SALY_TEST_RUNTIME_ROOT=roots.runtimeRoot;
process.env.SALY_TEST_STORAGE_PROFILE='ordinary';process.env.SALY_TEST_PG_BIN=pgBin;
const owner=await import(pathToFileURL(Object.keys(ownerPins)[0]).href),{createRunStorage}=await import(pathToFileURL(Object.keys(ownerPins)[1]).href);
const {localPostgresOptions}=await import(pathToFileURL(Object.keys(ownerPins)[2]).href);
const require=createRequire(path.join(repo,'lib/db/package.json')),pg=require('pg');
let runDirectory,cluster,data,started=false,nativeUncertain=false,port,admin,children=[],cases=[],failure,lastGrowth,peakBytes=0n,nativePhase='prepare-owned-storage';
const overallDeadline=Date.now()+600000;
const assertWorkDeadline=()=>assert.ok(Date.now()<overallDeadline,'Managed ordinary run exceeded its10minute work deadline; retain failed data');
const emptyPort=()=>new Promise((resolve,reject)=>{const listener=net.createServer();listener.once('error',reject);listener.listen(0,'127.0.0.1',()=>{const p=listener.address().port;listener.close(error=>error?reject(error):resolve(p));});});
const portClosed=()=>new Promise(resolve=>{const socket=net.connect({host:'127.0.0.1',port});socket.once('error',()=>{socket.destroy();resolve(true);});socket.once('connect',()=>{socket.destroy();resolve(false);});});
const alreadyExited=child=>child.exitCode!==null||child.signalCode!==null;
function boundedOwnedExit(child,milliseconds=20000){
 if(alreadyExited(child))return Promise.resolve();
 return new Promise((resolve,reject)=>{
  const finish=()=>{clearTimeout(timer);child.removeListener('exit',finish);resolve();};
  const timer=setTimeout(()=>{child.removeListener('exit',finish);reject(new Error('Owned child tree did not confirm exit within20seconds; FAILED_HELD'));},milliseconds);
  child.once('exit',finish);if(alreadyExited(child))finish();
 });
}
async function stopChildren(){for(const child of children){
 if(alreadyExited(child)||!Number.isSafeInteger(child.pid))continue;
 // Register the bounded waiter BEFORE taskkill so a fast exit cannot be missed.
 const closed=boundedOwnedExit(child);let killFailure;
 try{if(!alreadyExited(child))command('C:/Windows/System32/taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',timeout:15000});}catch(error){killFailure=error;}
 await closed;if(killFailure&&!alreadyExited(child))throw killFailure;
}}
async function runLane(name,files,env,logicalCategory=name,concurrency=2,nativeVitest=false){
 assert.ok([1,2].includes(concurrency));nativePhase=name;
 assertWorkDeadline();
 await owner.assertTestStorageBudget({force:true});lastGrowth=await capacity(cluster,runDirectory);peakBytes=BigInt(lastGrowth.runBytes)>peakBytes?BigInt(lastGrowth.runBytes):peakBytes;
 await durableJson(path.join(runDirectory,'progress.json'),{phase:name,cases,lastGrowth});console.log(JSON.stringify({phase:name,runDirectory}));
 const stdout=path.join(runDirectory,name+'.tap'),stderr=path.join(runDirectory,name+'.stderr'),a=fs.openSync(stdout,'wx'),b=fs.openSync(stderr,'wx');
 const resultPath=path.join(runDirectory,name+'.vitest.json');
 const args=typeof nativeVitest==='string'&&nativeVitest.startsWith('workflow:')?files:nativeVitest?[path.join(repo,'artifacts/api-server/node_modules/vitest/vitest.mjs'),'run','--config','C:/Projects/Catalyst Flooring/.local/testing-20261215/repair-api-focused.config.mjs',...files,'--reporter=json','--outputFile='+resultPath]:['--test','--test-reporter=tap','--test-concurrency='+concurrency,...files.map(file=>'scripts/'+file)];
 const child=spawn(process.execPath,args,{cwd:path.join(repo,nativeVitest?'artifacts/api-server':'lib/db'),env,windowsHide:true,stdio:['ignore',a,b]});children.push(child);
 let checking=false,budgetError,monitorClosed=false,laneTimer;
 // Native cases create/drop files during a lane. The adapter tolerates only
 // disappearing entries while measuring that live tree; the unchanged generic
 // owner performs its stricter checks at the quiet lane boundaries/finalization.
 const timer=setInterval(()=>{if(checking||monitorClosed)return;checking=true;(async()=>{try{lastGrowth=await capacity(cluster,runDirectory);peakBytes=BigInt(lastGrowth.runBytes)>peakBytes?BigInt(lastGrowth.runBytes):peakBytes;if(!monitorClosed)await durableJson(path.join(runDirectory,'growth.json'),{phase:name,peakOwnedRunBytes:String(peakBytes),...lastGrowth});}catch(error){budgetError=error;await stopChildren().catch(()=>{});}finally{checking=false;}})();},3000);
 let code;
 try{
  code=await new Promise((resolve,reject)=>{
   child.once('error',reject);child.once('exit',resolve);
   const remaining=Math.min(180000,overallDeadline-Date.now());
   laneTimer=setTimeout(()=>{const timeout=new Error(name+' exceeded its bounded lane/overall deadline; FAILED_HELD');budgetError=timeout;stopChildren().then(()=>reject(timeout),reject);},Math.max(1,remaining));
   if(alreadyExited(child))resolve(child.exitCode);
  });
 }finally{
  clearTimeout(laneTimer);clearInterval(timer);monitorClosed=true;
  const waitUntil=Date.now()+10000;while(checking&&Date.now()<waitUntil)await new Promise(resolve=>setTimeout(resolve,20));
  fs.closeSync(a);fs.closeSync(b);assert.ok(!checking,'Growth check did not settle within10seconds; FAILED_HELD');
 }
 const tap=await readFile(stdout,'utf8');let summary;
 if(typeof nativeVitest==='string'&&nativeVitest.startsWith('workflow:')){const marker=nativeVitest.slice(9),line=tap.split(/\r?\n/).findLast(row=>row.startsWith('{"'+marker+'"'));if(!line){const diagnostic=(await readFile(stderr,'utf8')).replace(/postgres(?:ql)?:\/\/[^\s]+/gi,'[synthetic database URL]');await durableJson(path.join(runDirectory,name+'-startup-diagnostic.json'),{phase:name,code,stdoutSha256:sha(stdout),stderrSha256:sha(stderr),stderrTail:diagnostic.slice(-12000),syntheticOnly:true});}assert.ok(line,'Require completed actual native workflow evidence');const report=JSON.parse(line);assert.equal(report[marker],'passed');assert.equal(report.checkCount,plan.nativeExpectedTests[name]);assert.equal(report.checks.length,report.checkCount);assert.equal(report.forbiddenProviderWrites??report.providerWrites,0);assert.equal(report.externalNetworkRequests??report.externalRequests,0);assert.equal(report.applicationPoolMaximum,2);assert.equal(new Set(report.distinctBackendPids).size,2);await durableJson(path.join(runDirectory,name+'-evidence.json'),report);summary={tests:report.checkCount,pass:report.checkCount,fail:0,skipped:0};}
 else if(nativeVitest){const report=JSON.parse(await readFile(resultPath,'utf8'));summary={tests:report.numTotalTests,pass:report.numPassedTests,fail:report.numFailedTests,skipped:report.numPendingTests};}
 else summary=Object.fromEntries([...tap.matchAll(/^# (tests|pass|fail|skipped) (\d+)$/gm)].map(match=>[match[1],Number(match[2])]));
 assert.equal(summary.tests,plan.nativeExpectedTests[name],'All expected native checks must run');
 assert.equal(summary.pass,plan.nativeExpectedTests[name],'Every expected native check must pass');
 const result={name,logicalCategory,selectedFileCount:files.length,files,concurrency,code,...summary,tapSha256:sha(stdout),stderrSha256:sha(stderr)};cases.push(result);await durableJson(path.join(runDirectory,'lane-'+name+'.json'),result);
 if(budgetError)throw budgetError;assert.equal(code,0,name+' lane failed');assert.equal(summary.fail,0);assert.equal(summary.skipped,0,'Native checks must not skip');
}
try{
 await owner.withTestStorageRun(import.meta.url,async()=>{
  const cfg=await owner.testStorageConfiguration(repo);runDirectory=cfg.runDirectory;const storage=await createRunStorage(repo);cluster=await storage.createCluster();data=path.join(cluster,'data');
  const temporary=path.join(runDirectory,'tmp');await mkdir(temporary);await checked(temporary);const tmpIdentity=await lstat(temporary,{bigint:true});
  owner.registerTestStorage({close:async()=>{},dispose:async({outcome,evidenceRetained,evidenceRequired})=>{
   if(outcome!=='passed'||!evidenceRetained||evidenceRequired||!owner.testStorageDisposalAuthorized())return {state:'retained'};
   assert.equal(await checked(temporary),temporary);assert.equal(path.dirname(temporary),runDirectory);const actual=await lstat(temporary,{bigint:true});assert.equal(actual.dev,tmpIdentity.dev);assert.equal(actual.ino,tmpIdentity.ino);
   const bytes=await measure(temporary,budgets.run);await durableJson(path.join(runDirectory,'temporary-disposal.json'),{path:temporary,bytes:String(bytes),outcome:'passed',verifiedStopped:true});await rm(temporary,{recursive:true});return {state:'data_disposed_logs_retained'};
  }});
  port=await emptyPort();const password='Synthetic-'+randomUUID()+'Aa1!',passwordFile=path.join(cluster,'synthetic-password');
  storage.setCloser(async()=>{let childError;try{await stopChildren();}catch(error){childError=error;}await admin?.end().catch(()=>{});if(started){try{command(path.join(pgBin,'pg_ctl.exe'),['-D',data,'-m','fast','-w','stop'],{stdio:'ignore'});started=false;}catch(error){nativeUncertain=true;childError??=error;}}const closed=await portClosed();if(await exists(passwordFile))await fs.promises.unlink(passwordFile);await durableJson(path.join(runDirectory,'shutdown.json'),{postgresStopped:!started&&!nativeUncertain,portClosed:closed,nativeStopUnverified:nativeUncertain,passwordFileRemoved:!await exists(passwordFile),cluster,data});if(nativeUncertain)throw new Error('Native bootstrap/start/stop was not confirmed; FAILED_HELD even if the selected port is closed');assert.ok(closed,'Owned database port must be closed');if(childError)throw childError;});
  assertWorkDeadline();fs.writeFileSync(passwordFile,password,{flag:'wx'});
  try{command(path.join(pgBin,'initdb.exe'),['-D',data,'-U','postgres','--pwfile',passwordFile,'--auth-host=scram-sha-256','--auth-local=scram-sha-256','--no-locale','--encoding=UTF8']);}catch(error){nativeUncertain=true;throw error;}finally{if(await exists(passwordFile))fs.unlinkSync(passwordFile);}
  assertWorkDeadline();try{command(path.join(pgBin,'pg_ctl.exe'),['-D',data,'-l',path.join(cluster,'postgres.log'),'-o',localPostgresOptions(port),'-w','start'],{stdio:'ignore'});started=true;}catch(error){nativeUncertain=true;throw error;}
  const url=new URL(`postgresql://postgres@127.0.0.1:${port}/postgres`);url.password=password;
  admin=new pg.Client({connectionString:url.href,connectionTimeoutMillis:10000,query_timeout:15000});await admin.connect();owner.guardTestClientQueries(admin);
  assert.equal((await admin.query('show listen_addresses')).rows[0].listen_addresses,'127.0.0.1');
  const sourceIdentity={...plan,status:'ACTUAL_TARGETED_REFUND_NATIVE_RUN',cluster,runDirectory,fixtureAdapters:'Source-bundled actual app; explicitly synthetic identity/OAuth/provider fixtures, not real provider verification'};
  await durableJson(path.join(runDirectory,'source-runtime-storage.json'),sourceIdentity);
  const env={...safeEnv,TEMP:temporary,TMP:temporary,CATALYST_ISOLATED_TEST:'true',PLATFORM_ENABLED:'false',NODE_ENV:'production',DEMO_MODE:'false',DEMO_ACCESS_ENABLED:'false',BACKGROUND_WORKERS_ENABLED:'false',QUICKBOOKS_ENCRYPTION_KEY:'Synthetic-'+randomUUID(),QUICKBOOKS_WEBHOOK_VERIFIER:'Synthetic-'+randomUUID(),LOG_LEVEL:'silent',APP_BASE_URL:'http://127.0.0.1:64912'};
  const migration=await import(pathToFileURL(path.join(repo,'lib/db/scripts/migration-runner.mjs')).href),all=await migration.loadMigrations();assert.equal(all.length,39);assert.equal(all.at(-1).id,'0038_quickbooks_refund_reconciliation');
  const createDatabase=async name=>{assert.match(name,/^(qbo_refund|accounting_repair|qbo_refund_migration)_[a-f0-9]{32}$/);await admin.query('CREATE DATABASE "'+name+'"');const target=new URL(url);target.pathname='/'+name;return target;};
  const schemaName='qbo_refund_migration_'+randomUUID().replaceAll('-',''),schemaUrl=await createDatabase(schemaName);
  await runLane('schema38-preservation',['quickbooks-refund-postgres.test.mjs'],{...env,TEST_DATABASE_URL:schemaUrl.href},'schema38-preservation',1,false);await admin.query('DROP DATABASE "'+schemaName+'"');
  const apiRequire=createRequire(path.join(repo,'artifacts/api-server/package.json')),esbuild=apiRequire('esbuild');
  try{for(const fixture of [{name:'invoice-settlement',database:'accounting_repair_',entry:'invoice-settlement-workflow.ts',marker:'invoiceSettlementNative'},{name:'refund-reconciliation',database:'qbo_refund_',entry:'refund-reconciliation-workflow.ts',marker:'refundReconciliationNative'}]){
   assertWorkDeadline();const database=fixture.database+randomUUID().replaceAll('-',''),target=await createDatabase(database),connection=new pg.Client({connectionString:target.href,connectionTimeoutMillis:10000,query_timeout:30000});await connection.connect();try{await migration.runMigrations(connection,{migrations:all,expectedColumns:await migration.loadExpectedColumns(),expectedForeignKeys:await migration.loadExpectedForeignKeys()});}finally{await connection.end();}
   const runner=path.join(temporary,fixture.name+'.mjs');nativePhase='bundle-'+fixture.name;
   await esbuild.build({entryPoints:[path.join(repo,'artifacts/api-server/test-support',fixture.entry)],outfile:runner,bundle:true,platform:'node',format:'esm',logLevel:'silent',external:['pg-native','argon2','pino','pino-http','pino-pretty'],plugins:[{name:'qualified-installed-externals',setup(build){build.onResolve({filter:/^(argon2|pino|pino-http|pino-pretty)$/},args=>({path:pathToFileURL(apiRequire.resolve(args.path)).href,external:true}));}}],banner:{js:'import {createRequire as fixtureRequire} from "node:module";globalThis.require=fixtureRequire('+JSON.stringify(path.join(repo,'artifacts/api-server/package.json'))+');'}});
   await runLane(fixture.name,[runner],{...env,DATABASE_URL:target.href},fixture.name,1,'workflow:'+fixture.marker);await admin.query('DROP DATABASE "'+database+'"');
  }}finally{esbuild.stop();}
  assert.deepEqual(cases.map(row=>row.name),plan.nativeLanes);assert.equal(cases.reduce((sum,row)=>sum+row.pass,0),17);
  nativePhase='verify-source-and-finalize';
  for(const input of sourceInputs.files)assert.equal(sha(path.join(repo,input.path)),input.sha256,'Source changed during verification');
  for(const bundle of applicationBundles)assert.equal(sha(bundle.path),bundle.sha256,'Bundle changed during verification');
  assert.deepEqual((await admin.query("select datname from pg_database where datname not in ('postgres','template0','template1')")).rows,[],'Every native fixture must close/drop its own synthetic databases');
  assertWorkDeadline();assert.equal(git(['rev-parse','HEAD']),expectedHead);assert.equal(git(['status','--porcelain']),'');await media();lastGrowth=await capacity(cluster,runDirectory);assertWorkDeadline();
  await durableJson(path.join(runDirectory,'verification-result.json'),{status:'PASS_TARGETED_REFUND_NATIVE_CHECKS',head:expectedHead,cases,peakOwnedRunBytes:String(peakBytes),lastGrowth,providerTransactions:0,cloudActions:0});
 });
}catch(error){failure={phase:nativePhase,name:error.name,code:error.code??null,signal:error.signal??null,killed:error.killed??false,message:String(error.message).replace(/postgres(?:ql)?:\/\/[^\s]+/gi,'[synthetic-db-url]').slice(-12000)};if(runDirectory)await durableJson(path.join(runDirectory,'managed-failure-diagnostic.json'),{syntheticOnly:true,failure,rawLaneStdoutAndStderrRetained:true});process.exitCode=1;}
const final={status:failure?'FAILED_HELD_FOR_ARCHIVE_REVIEW':'PASSED_TARGETED_REFUND_NATIVE_CHECKS',head:expectedHead,runDirectory,cluster,cases,failure,postgresStopped:!started&&!nativeUncertain,rawDataExists:data?await exists(data):false,archiveRequiredBeforeAnyFailedDataRemoval:Boolean(failure),sourceAndDependencyCopies:0,providerTransactions:0,cloudActions:0};
await durableJson(path.join(packet,'refund-native-latest.json'),final);console.log(JSON.stringify(final));
