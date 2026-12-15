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
const expectedRepo='C:\\Users\\Josh\\.codex\\worktrees\\works-failure-repairs-20261215\\knox-flooring-operations';
assert.equal(repo.toLowerCase(),expectedRepo.toLowerCase(),'Use this adapter only for its reviewed Flooring checkout');
const packet="C:/Projects/Catalyst Flooring/.local/testing-20261215/accounting-managed-native";
// BEGIN PURE FINANCIAL PLAN GUARDS
function parseNativeMode(argv){
 assert.equal(argv.length,2,'Require one explicit mode and one exact pin');
 const planning=['--plan','--plan-financial'].includes(argv[0]);
 assert.ok(planning||['--execute','--execute-financial'].includes(argv[0]),'No arbitrary lane skip is supported');
 assert.match(argv[1],planning?/^[a-f0-9]{40}$/:/^[a-f0-9]{64}$/,'Require an exact head or reviewed plan hash');
 return {planning,financialOnly:argv[0].endsWith('-financial')};
}
function verifyPrior125Counts(proof){
 assert.equal(proof.kind,'ROOT_VERIFIED_EXISTING_NATIVE_125_PASS_PROOF');assert.equal(proof.sourceHead,'6e221157755070f9a61b754aa0a89e2462bb69d5');
 assert.equal(proof.checksPassed,125);assert.equal(proof.checksFailed,0);assert.equal(proof.checksSkipped,0);assert.equal(proof.postgresStopped,true);
 const expected={'db-imports':5,'db-schemas':16,'db-coverage':8,'reviewed-invoice':37,release:57,sms:1,financial:1};
 assert.deepEqual(proof.caseResults.map(row=>row.name).sort(),Object.keys(expected).sort());
 for(const row of proof.caseResults){assert.equal(row.tests,expected[row.name]);assert.equal(row.pass,row.tests);assert.equal(row.fail,0);assert.equal(row.skipped,0);assert.equal(row.code,0);}
}
function verifyFinancialSourceDelta(previous,current){
 const allowed=['.github/workflows/catalyst-linux-verification.yml','lib/db/scripts/invoice-settlement-postgres.test.mjs','scripts/managed-phase1-native-20261215.mjs'];
 assert.equal(previous.files.length,1275);assert.equal(current.files.length,1275);
 assert.deepEqual(current.files.map(row=>row.path).sort(),previous.files.map(row=>row.path).sort(),'Source membership must remain exact');
 const old=new Map(previous.files.map(row=>[row.path,row.sha256]));
 const changed=current.files.filter(row=>old.get(row.path)!==row.sha256).map(row=>row.path).sort();
 assert.deepEqual(changed,allowed,'Only the declared loader/diagnostics verification files may differ');return changed;
}
// END PURE FINANCIAL PLAN GUARDS
const argv=process.argv.slice(2),{planning,financialOnly}=parseNativeMode(argv);
const planPath=path.join(packet,financialOnly?'managed-phase1-financial-plan.json':'managed-phase1-plan.json');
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
const dbOriginalFiles=['migration-runner.test.mjs','customer-import-postgres.test.mjs','legacy-history-schema.test.mjs','legacy-history-postgres.test.mjs','supplier-import-schema.test.mjs','supplier-import-postgres.test.mjs','open-po-import-schema.test.mjs','open-po-import-postgres.test.mjs','active-job-import-schema.test.mjs','active-job-import-postgres.test.mjs','vendor-bill-coverage-schema.test.mjs','vendor-bill-coverage-postgres.test.mjs','vendor-bill-coverage-concurrency-independent.test.mjs','quickbooks-quantity-policy-schema.test.mjs'];
const dbExpectedFiles=[...dbOriginalFiles,'invoice-credit-schema.test.mjs'];
const dbPartitions={
 imports:{concurrency:2,files:['customer-import-postgres.test.mjs','legacy-history-postgres.test.mjs','supplier-import-postgres.test.mjs','open-po-import-postgres.test.mjs','active-job-import-postgres.test.mjs']},
 schemas:{concurrency:1,files:['migration-runner.test.mjs','legacy-history-schema.test.mjs','supplier-import-schema.test.mjs','open-po-import-schema.test.mjs','active-job-import-schema.test.mjs','quickbooks-quantity-policy-schema.test.mjs','invoice-credit-schema.test.mjs']},
 coverage:{concurrency:2,files:['vendor-bill-coverage-schema.test.mjs','vendor-bill-coverage-postgres.test.mjs','vendor-bill-coverage-concurrency-independent.test.mjs']},
};
const partitionFiles=Object.values(dbPartitions).flatMap(part=>part.files);
assert.equal(partitionFiles.length,dbExpectedFiles.length);assert.equal(new Set(partitionFiles).size,dbExpectedFiles.length);
assert.deepEqual([...partitionFiles].sort(),[...dbExpectedFiles].sort(),'Every original DB test file must run exactly once');
assert.deepEqual(partitionFiles.filter(file=>file!=='invoice-credit-schema.test.mjs').sort(),[...dbOriginalFiles].sort(),'Every original14-file DB multiset must remain exact');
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
const testConfig={path:'C:/Projects/Catalyst Flooring/.local/testing-20261215/repair-api-focused.config.mjs',sha256:sha('C:/Projects/Catalyst Flooring/.local/testing-20261215/repair-api-focused.config.mjs')};
const runtimeFiles=['initdb.exe','pg_ctl.exe','postgres.exe','pg_dump.exe','pg_restore.exe'].map(name=>({name,path:path.join(pgBin,name),sha256:sha(path.join(pgBin,name))}));
const applicationBundles=['artifacts/api-server/dist/index.mjs','artifacts/api-server/dist/recovery.mjs','artifacts/knox-flooring/dist/public/index.html'].map(name=>({path:path.join(repo,name),sha256:sha(path.join(repo,name))}));
const sourceInputsPath=path.join(packet,financialOnly?'phase1-financial-source-inputs.json':'phase1-source-inputs.json');
let sourceInputs;
if(planning){const files=git(['ls-files','-z']).split('\0').filter(Boolean).sort().map(input=>({path:input,sha256:sha(path.join(repo,input))}));assert.ok(files.length>1000);sourceInputs={head:expectedHead,files};await durableJson(sourceInputsPath,sourceInputs);}
else sourceInputs=JSON.parse(await readFile(sourceInputsPath,'utf8'));
assert.equal(sourceInputs.head,expectedHead);assert.ok(sourceInputs.files.length>1000);
for(const input of sourceInputs.files)assert.equal(sha(path.join(repo,input.path)),input.sha256,'Pinned source input changed');
const prior125Path='C:/Projects/Catalyst Flooring/.local/testing-20261215/phase1-native-125-passed-proof.json';
const prior125Sha='cbe7896067f6ac12b9207cfa61381cdaaf35450deb3dcdb7027cf400f19d7448';
const priorHold=path.join(packet,'frozen-before-financial-only-6e221');
async function verifiedPrior125(){
 assert.equal(sha(prior125Path),prior125Sha,'The actual root-verified native proof changed');
 const proof=JSON.parse(await readFile(prior125Path,'utf8'));verifyPrior125Counts(proof);
 const previousPlanPath=path.join(priorHold,'managed-phase1-plan.json');assert.equal(sha(previousPlanPath),'7ac9c21b10b7814aaabf66b29c3a60ef9eef8f6b0676a4b30401b66a9631455c');
 const previousPlan=JSON.parse(await readFile(previousPlanPath,'utf8'));assert.equal(previousPlan.head,proof.sourceHead);assert.deepEqual(previousPlan.applicationBundles,applicationBundles,'The pinned original normal/recovery/UI artifacts must remain unchanged');
 const previousInputsPath=path.join(priorHold,'phase1-source-inputs.json');assert.equal(sha(previousInputsPath),previousPlan.sourceInputs.sha256);
 const previousInputs=JSON.parse(await readFile(previousInputsPath,'utf8'));assert.equal(previousInputs.head,proof.sourceHead);
 const resultPath=path.join(priorHold,'managed-phase1-latest.json');assert.equal(sha(resultPath),proof.runResult.sha256);
 const result=JSON.parse(await readFile(resultPath,'utf8'));assert.equal(result.head,proof.sourceHead);assert.equal(result.postgresStopped,true);assert.equal(result.status,'FAILED_HELD_FOR_ARCHIVE_REVIEW');
 assert.deepEqual(result.cases,proof.caseResults);
 const artifacts=[];for(const row of proof.caseResults){for(const [suffix,pinned]of[['.tap',row.tapSha256],['.stderr',row.stderrSha256]]){const file=path.join(proof.sourceRun,row.name+suffix);assert.equal(sha(file),pinned,'A retained actual native result changed');artifacts.push({file,sha256:pinned});}}
 const shutdown=JSON.parse(await readFile(path.join(proof.sourceRun,'shutdown.json'),'utf8'));assert.equal(shutdown.postgresStopped,true);assert.equal(shutdown.portClosed,true);assert.equal(shutdown.nativeStopUnverified,false);
 const originalRuntime=JSON.parse(await readFile(path.join(proof.sourceRun,'source-runtime-storage.json'),'utf8'));assert.equal(originalRuntime.head,proof.sourceHead);assert.deepEqual(originalRuntime.applicationBundles,applicationBundles,'Use the unchanged normal/recovery/UI artifacts');
 assert.match(await readFile(path.join(proof.sourceRun,'invoice-settlement.stderr'),'utf8'),/ERR_MODULE_NOT_FOUND[\s\S]*pino-http/);
 assert.equal(fs.statSync(path.join(proof.sourceRun,'invoice-settlement.tap')).size,0,'The inherited proof must not claim financial scenarios ran');
 const changedVerificationFiles=verifyFinancialSourceDelta(previousInputs,sourceInputs);
 return {path:prior125Path,sha256:prior125Sha,sourceHead:proof.sourceHead,sourceManifest:{path:previousInputsPath,sha256:sha(previousInputsPath)},actualNativeChecksPassed:125,checksFailed:0,checksSkipped:0,artifacts,changedVerificationFiles,normalRecoveryAndUiBundlesUnchanged:true};
}
const inherited125=financialOnly?await verifiedPrior125():null;
const plan={schema:1,nativeMode:financialOnly?'financial-only-from-root-verified125':'full131',inherited125,status:'PLAN_ONLY_NO_EXTERNAL_ROOT_OR_DATABASE_CREATED',source:repo,head:expectedHead,adapterSha256:sha(fileURLToPath(import.meta.url)),media:identity,activeRoot,projectRoot,...roots,
 budgets:Object.fromEntries(Object.entries(budgets).map(([name,value])=>[name,String(value)])),preflight:available,sharedOwnerPins:ownerPins,runtimeFiles,applicationBundles,testConfig,sourceInputs:{path:sourceInputsPath,sha256:sha(sourceInputsPath),inputFilesChecked:sourceInputs.files.length},
 scenario:'Existing Flooring synthetic adapters; Northstar catalog is not force-adopted',sourceAndDependenciesCopied:false,runtimeInstalled:false,externalMissingBehavior:'FAIL_NO_C_FALLBACK',
 successfulData:'Shared owner stops new PG cluster, retains synced reports/identities/logs, then disposes only its new successful PGDATA and owned temp files',
 failedOrUnknownData:'Retain exact external owned data and logs; archive and verify recovery evidence before any removal. No automatic failed-data disposal.',
 limits:['Measured boundaries and periodic growth checks are not OS quotas.','No global registry for other products is claimed; this adapter measures the complete configured shared-active tree against10GiB.','Cold archive root is immutable and is never used as active scratch.'],
 latestSchema:'0037_invoice_verified_credits',dbOriginalFiles,dbExpectedFiles,dbPartitions,nativeLanes:financialOnly?['invoice-settlement']:['db-imports','db-schemas','db-coverage','reviewed-invoice','release','sms','financial','invoice-settlement'],nativeExpectedTests:financialOnly?{'invoice-settlement':6}:{'db-imports':5,'db-schemas':16,'db-coverage':8,'reviewed-invoice':37,release:57,sms:1,financial:1,'invoice-settlement':6},deadlines:{sublaneMilliseconds:180000,overallWorkMilliseconds:600000},includesNormalAndRecoveryBundles:true,providerTransactions:0,cloudActions:0};
if(planning){await durableJson(planPath,plan);console.log(JSON.stringify(plan));process.exit(0);}
assert.equal(sha(planPath),argv[1],'Execute only the exact reviewed plan bytes');
const reviewedPlan=JSON.parse(await readFile(planPath,'utf8'));
for(const key of ['adapterSha256','head','media','activeRoot','projectRoot','runRoot','fixtureRoot','runtimeRoot','budgets','sharedOwnerPins','runtimeFiles','applicationBundles','sourceInputs','testConfig','nativeExpectedTests','nativeMode','inherited125','deadlines'])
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
 const args=nativeVitest==='workflow'?files:nativeVitest?[path.join(repo,'artifacts/api-server/node_modules/vitest/vitest.mjs'),'run','--config','C:/Projects/Catalyst Flooring/.local/testing-20261215/repair-api-focused.config.mjs',...files,'--reporter=json','--outputFile='+resultPath]:['--test','--test-reporter=tap','--test-concurrency='+concurrency,...files.map(file=>'scripts/'+file)];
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
 if(nativeVitest==='workflow'){const line=tap.split(/\r?\n/).findLast(row=>row.startsWith('{"invoiceSettlementNative"'));if(!line){const stderrText=(await readFile(stderr,'utf8')).replace(/postgres(?:ql)?:\/\/[^\s]+/gi,'[synthetic database URL]');await durableJson(path.join(runDirectory,'invoice-settlement-startup-diagnostic.json'),{phase:'workflow-process',code,stdoutSha256:sha(stdout),stderrSha256:sha(stderr),stderrTail:stderrText.slice(-12000),syntheticOnly:true});}assert.ok(line,'Require completed native accounting evidence; inspect the retained startup diagnostic');const report=JSON.parse(line);assert.equal(report.invoiceSettlementNative,'passed');assert.equal(report.forbiddenProviderWrites,0);assert.equal(report.externalNetworkRequests,0);assert.equal(report.applicationPoolMaximum,2);assert.equal(new Set(report.distinctBackendPids).size,2);summary={tests:report.checkCount,pass:report.checkCount,fail:0,skipped:0};await durableJson(path.join(runDirectory,'invoice-settlement-evidence.json'),report);}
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
  const sourceIdentity={...plan,status:'ACTUAL_MANAGED_NATIVE_RUN',cluster,runDirectory,apiBundle:{path:path.join(repo,'artifacts/api-server/dist/index.mjs'),sha256:sha(path.join(repo,'artifacts/api-server/dist/index.mjs'))},recoveryBundle:{path:path.join(repo,'artifacts/api-server/dist/recovery.mjs'),sha256:sha(path.join(repo,'artifacts/api-server/dist/recovery.mjs'))},fixtureAdapters:'Existing source-controlled Flooring synthetic adapters; no real tenant or provider'};
  await durableJson(path.join(runDirectory,'source-runtime-storage.json'),sourceIdentity);
  const env={...safeEnv,TEMP:temporary,TMP:temporary,TEST_DATABASE_URL:url.href,PG_BIN:pgBin,DEMO_MODE:'true',DEMO_ACCESS_ENABLED:'false'};
  if(!financialOnly){for(const [name,part] of Object.entries(dbPartitions))await runLane('db-'+name,part.files,env,'db',part.concurrency);
  assert.deepEqual(cases.filter(row=>row.logicalCategory==='db').flatMap(row=>row.files).sort(),[...dbExpectedFiles].sort(),'Execute all original14 DB files plus new0037 exactly once');
  const recoveryDatabase='qbo_invoice_recovery_'+randomUUID().replaceAll('-','');assert.match(recoveryDatabase,/^qbo_invoice_recovery_[a-f0-9]{32}$/);
  await admin.query('CREATE DATABASE "'+recoveryDatabase+'"');const recoveryUrl=new URL(url);recoveryUrl.pathname='/'+recoveryDatabase;
  await runLane('reviewed-invoice',['src/lib/quickbooks-invoice-recovery.test.ts'],{...env,QBO_INVOICE_RECOVERY_TEST_DATABASE_URL:recoveryUrl.href},'reviewed-invoice',1,true);
  await admin.query('DROP DATABASE "'+recoveryDatabase+'"');
  await runLane('release',['release-workflows.test.mjs'],env);
  await runLane('sms',['sms-preferences-workflow.test.mjs'],env);
  await runLane('financial',['financial-cutover-postgres.test.mjs'],env);
  }
  nativePhase='migrate-invoice-settlement';
  const accountingDatabase='accounting_repair_'+randomUUID().replaceAll('-','');assert.match(accountingDatabase,/^accounting_repair_[a-f0-9]{32}$/);
  await admin.query('CREATE DATABASE "'+accountingDatabase+'"');const accountingUrl=new URL(url);accountingUrl.pathname='/'+accountingDatabase;
  const migration=await import(pathToFileURL(path.join(repo,'lib/db/scripts/migration-runner.mjs')).href),accountingClient=new pg.Client({connectionString:accountingUrl.href});
  await accountingClient.connect();try{await migration.runMigrations(accountingClient,{migrations:await migration.loadMigrations(),expectedColumns:await migration.loadExpectedColumns(),expectedForeignKeys:await migration.loadExpectedForeignKeys()});assert.equal((await accountingClient.query('select id from catalyst_schema_migrations order by id desc limit 1')).rows[0].id,'0037_invoice_verified_credits');}finally{await accountingClient.end();}
  const accountingRunner=path.join(temporary,'invoice-settlement-workflow.mjs');
  const apiRequire=createRequire(path.join(repo,'artifacts/api-server/package.json')),esbuild=apiRequire('esbuild');
  nativePhase='bundle-invoice-settlement';
  await esbuild.build({entryPoints:[path.join(repo,'artifacts/api-server/test-support/invoice-settlement-workflow.ts')],outfile:accountingRunner,bundle:true,platform:'node',format:'esm',logLevel:'silent',external:['pg-native','argon2','pino','pino-http','pino-pretty'],plugins:[{name:'qualified-installed-externals',setup(build){build.onResolve({filter:/^(argon2|pino|pino-http|pino-pretty)$/},args=>({path:pathToFileURL(apiRequire.resolve(args.path)).href,external:true}));}}],banner:{js:'import {createRequire as fixtureRequire} from "node:module";globalThis.require=fixtureRequire('+JSON.stringify(path.join(repo,'artifacts/api-server/package.json'))+');'}});
  await runLane('invoice-settlement',[accountingRunner],{...env,DATABASE_URL:accountingUrl.href,APP_BASE_URL:'http://127.0.0.1:64912',CATALYST_ISOLATED_TEST:'true',PLATFORM_ENABLED:'false',NODE_ENV:'production',DEMO_MODE:'false',DEMO_ACCESS_ENABLED:'false',BACKGROUND_WORKERS_ENABLED:'false',QUICKBOOKS_ENCRYPTION_KEY:'Synthetic-managed-'+randomUUID(),LOG_LEVEL:'silent'},'invoice-settlement',1,'workflow');
  esbuild.stop();await admin.query('DROP DATABASE "'+accountingDatabase+'"');
  nativePhase='verify-source-and-inherited-evidence';
  if(financialOnly)assert.deepEqual(await verifiedPrior125(),inherited125,'Retained native125 provenance changed during the six-group run');
  for(const input of sourceInputs.files)assert.equal(sha(path.join(repo,input.path)),input.sha256,'Source changed during verification');
  for(const bundle of applicationBundles)assert.equal(sha(bundle.path),bundle.sha256,'Bundle changed during verification');
  assert.deepEqual((await admin.query("select datname from pg_database where datname not in ('postgres','template0','template1')")).rows,[],'Every native fixture must close/drop its own synthetic databases');
  assertWorkDeadline();assert.equal(git(['rev-parse','HEAD']),expectedHead);assert.equal(git(['status','--porcelain']),'');await media();lastGrowth=await capacity(cluster,runDirectory);assertWorkDeadline();
  await durableJson(path.join(runDirectory,'verification-result.json'),{status:'PASS_NATIVE_RELEASE_CHECKS',head:expectedHead,cases,peakOwnedRunBytes:String(peakBytes),lastGrowth,providerTransactions:0,cloudActions:0});
 });
}catch(error){failure={phase:nativePhase,name:error.name,code:error.code??null,signal:error.signal??null,killed:error.killed??false,message:String(error.message).replace(/postgres(?:ql)?:\/\/[^\s]+/gi,'[synthetic-db-url]').slice(-12000)};if(runDirectory)await durableJson(path.join(runDirectory,'managed-failure-diagnostic.json'),{syntheticOnly:true,failure,rawLaneStdoutAndStderrRetained:true});process.exitCode=1;}
const final={status:failure?'FAILED_HELD_FOR_ARCHIVE_REVIEW':'PASSED_MANAGED_NATIVE_RELEASE',head:expectedHead,runDirectory,cluster,cases,failure,postgresStopped:!started&&!nativeUncertain,rawDataExists:data?await exists(data):false,archiveRequiredBeforeAnyFailedDataRemoval:Boolean(failure),sourceAndDependencyCopies:0,providerTransactions:0,cloudActions:0};
await durableJson(path.join(packet,financialOnly?'managed-phase1-financial-latest.json':'managed-phase1-latest.json'),final);console.log(JSON.stringify(final));
