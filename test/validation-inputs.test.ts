// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { importInputs, type InputManifest } from '../research/validation/inputs.js';
import { defaults, type Dataset, type Bar } from '../research/validation/types.js';
import { through, validateData, validateConfig } from '../research/validation/data.js';

const bar = (date='2025-01-02'): Bar => ({date,open:10,high:11,low:9,close:10,volume:1000,totalReturn:10,split:1,distribution:0});
const config = {...defaults,stocks:['TEST.AX'],etfs:['VAS.AX'],assessmentYears:[],agent:{kind:'pi' as const,model:'provider/model-id',timeoutMs:1000}};
const data = (): Dataset => ({schema:'validation-data.v1',source:'synthetic fixture',retrievedAt:'2025-01-04T00:00:00Z',actionsComplete:false,membershipComplete:false,sessions:['2025-01-02','2025-01-03'],symbols:{'TEST.AX':[bar(),bar('2025-01-03')],'VAS.AX':[bar(),bar('2025-01-03')]},membership:{},cashReturns:{}});
const evidence = (file:string) => ({file,source:'synthetic fixture',retrievedAt:'2025-01-04T00:00:00Z',complete:true,from:'2025-01-02',to:'2025-01-03',symbols:['TEST.AX','VAS.AX']});
async function fixture(t: any) {
  const dir = await mkdtemp(path.join(tmpdir(),'foundry-input-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(path.join(dir,'actions.csv'),'symbol,date,split,distribution,distributionPayDate\nTEST.AX,2025-01-03,1,1,2025-01-06\n');
  await writeFile(path.join(dir,'members.csv'),'symbol,from,to\nTEST.AX,2025-01-02,2025-01-03\nVAS.AX,2025-01-02,2025-01-03\n');
  await writeFile(path.join(dir,'sessions.csv'),'date\n2025-01-02\n2025-01-03\n');
  await writeFile(path.join(dir,'cash.csv'),'date,return\n2025-01-02,0\n2025-01-03,0.001\n');
  const manifest: InputManifest = {schema:'validation-inputs.v1',actions:evidence('actions.csv'),membership:evidence('members.csv'),sessions:evidence('sessions.csv'),cash:evidence('cash.csv')};
  return {dir,manifest};
}
test('sourced actions, cash, membership and calendar import with content snapshots',async t=>{
  const {dir,manifest}=await fixture(t),original=data();original.symbols['TEST.AX'][1].close=9;
  const result=await importInputs(original,config,manifest,dir);
  assert.deepEqual(result.report.limitations,[]);
  assert.equal(result.data.symbols['TEST.AX'][1].distributionPayDate,'2025-01-06');
  assert.equal(result.data.cashReturns['2025-01-03'],.001);
  assert.equal(Object.keys(result.snapshots).length,4);
  assert.equal(original.symbols['TEST.AX'][1].distribution,0);
  assert.equal(result.data.evidence?.length,4);
});
test('bad price corrections are rejected; valid sourced replacements have before/after receipts',async t=>{
  const {dir,manifest}=await fixture(t),original=data();original.symbols['TEST.AX'][0].high=8;original.symbols['TEST.AX'][1].close=9;
  const file=path.join(dir,'prices.csv');
  const header='symbol,date,open,high,low,close,volume,totalReturn\n';
  await writeFile(file,header+'TEST.AX,2025-01-02,10,11,9,10,1000,10\n');
  manifest.prices=[evidence('prices.csv')];
  const result=await importInputs(original,config,manifest,dir);
  assert.equal(result.report.changes.length,1);assert.equal(result.report.changes[0].before?.high,8);assert.equal(result.report.ready,true);
  await writeFile(file,header+'TEST.AX,2025-01-02,10,8,9,10,1000,10\n');
  const rejected=await importInputs(original,config,manifest,dir);
  assert.equal(rejected.report.rejected.length,1);assert.equal(rejected.report.ready,false);
  assert.equal(rejected.data.symbols['TEST.AX'][0].high,8);
});
test('complete flags cannot substitute for evidence or missing rows',async t=>{
  const original=data();original.actionsComplete=true;original.membershipComplete=true;
  const issues=validateData(original,config);
  assert(issues.some(x=>x.includes('source evidence')));assert(issues.some(x=>x.includes('calendar')));
  const {dir,manifest}=await fixture(t);original.symbols['TEST.AX'].pop();
  delete manifest.actions;
  const result=await importInputs(original,config,manifest,dir);
  assert(result.report.limitations.some(x=>x.includes('missing member sessions')));
});
test('duplicates and absent cash values fail instead of becoming zero',async t=>{
  const {dir,manifest}=await fixture(t);
  await writeFile(path.join(dir,'cash.csv'),'date,return\n2025-01-02,\n');
  await assert.rejects(importInputs(data(),config,manifest,dir),/Invalid cash return/);
  await writeFile(path.join(dir,'cash.csv'),'date,return\n2025-01-02,0\n2025-01-02,0\n');
  await assert.rejects(importInputs(data(),config,manifest,dir),/Duplicate CSV/);
});
test('historical price repairs invalidate forecasts based on the older snapshot',async t=>{
  const {dir,manifest}=await fixture(t),original=data();
  original.forecasts={'TEST.AX':{'2025-01-03':{asOf:'2025-01-03',horizonDays:10,predictedReturnPct:2}}};
  await writeFile(path.join(dir,'prices.csv'),'symbol,date,open,high,low,close,volume,totalReturn\nTEST.AX,2025-01-02,10,12,9,10,1000,10\n');
  manifest.prices=[evidence('prices.csv')];
  const result=await importInputs(original,config,manifest,dir);
  assert.equal(result.data.forecasts,undefined);assert(result.report.limitations.some(x=>x.includes('regenerate pinned TimesFM')));
});
test('future changes do not appear in bounded training data or membership exits',()=>{
  const original=data();original.membership={'TEST.AX':[{from:'2025-01-02',to:'2025-01-03'}]};
  const bounded=through(original,'2025-01-02');
  assert.equal(bounded.symbols['TEST.AX'].length,1);assert.equal(bounded.membership['TEST.AX'][0].to,'9999-12-31');
});
test('configuration rejects nonfinite fees and an unknown benchmark',()=>{
  assert.throws(()=>validateConfig({...config,assessmentYears:[2025],brokerage:NaN}),/costs/);
  assert.throws(()=>validateConfig({...config,assessmentYears:[2025],benchmark:'wrong' as any}),/benchmark/);
});

test('replacement forecasts must name the exact corrected price snapshot',async t=>{
  const {dir,manifest}=await fixture(t),original=data();original.symbols['TEST.AX'][1].close=9;
  const prepared=await importInputs(original,config,manifest,dir);
  const payload={schema:'validation-forecasts.v1',model:{name:'fixture',revision:'a'.repeat(40),context:256,stride:5,inference:{},inputFingerprint:prepared.report.forecastInputHash,license:'fixture',productionPermitted:false},forecasts:{'TEST.AX':{'2025-01-03':{asOf:'2025-01-03',horizonDays:10,predictedReturnPct:1}}}};
  await writeFile(path.join(dir,'forecasts.json'),JSON.stringify(payload));
  manifest.forecasts={file:'forecasts.json',source:'synthetic fixture',retrievedAt:'2025-01-04T00:00:00Z'};
  const result=await importInputs(original,config,manifest,dir);
  assert.equal(result.report.ready,true);assert.deepEqual(result.data.forecasts,payload.forecasts);
  payload.model.inputFingerprint='wrong';await writeFile(path.join(dir,'forecasts.json'),JSON.stringify(payload));
  await assert.rejects(importInputs(original,config,manifest,dir),/snapshot fingerprint/);
});
