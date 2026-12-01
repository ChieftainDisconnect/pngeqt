import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCampaign, evaluateCandidate, evaluation, assess, audit, events, loadCampaign } from '../research/validation/campaign.js';
import { defaults, type Dataset, type CampaignConfig } from '../research/validation/types.js';
import { digest, getManifest, putManifest, recordEvent } from '../src/evidence.js';
import { cscv, type CscvReport } from '../research/trade-long/cscv.js';

function fixture() {
  const sessions:string[]=[];
  for(let time=Date.parse('2016-12-01');time<=Date.parse('2019-12-31');time+=86400000){const day=new Date(time);if(day.getUTCDay()%6)sessions.push(day.toISOString().slice(0,10));}
  const config:CampaignConfig={...defaults,stocks:['TEST.AX'],etfs:['VAS.AX'],assessmentYears:[2019],independentSearches:1,variantsPerSearch:1,bootstrapSamples:1000,agent:{kind:'pi',model:'fixture/no-network',timeoutMs:1000}};
  const data:Dataset={schema:'validation-data.v1',source:'synthetic integration fixture',retrievedAt:'2020-01-01T00:00:00Z',actionsComplete:true,membershipComplete:true,sessions,
    symbols:Object.fromEntries(['TEST.AX','VAS.AX'].map(s=>[s,sessions.map((date,i)=>({date,open:10+i*.01,high:11+i*.01,low:9+i*.01,close:10+i*.01,totalReturn:10+i*.01,volume:1000000,split:1,distribution:0}))])),
    membership:Object.fromEntries(['TEST.AX','VAS.AX'].map(s=>[s,[{from:sessions[0],to:'9999-12-31'}]])),cashReturns:Object.fromEntries(sessions.map(d=>[d,0])),
    evidence:['actions','membership','sessions','cash'].map(kind=>({kind:kind as any,source:'synthetic fixture',retrievedAt:'2020-01-01T00:00:00Z',sha256:digest('fixture'),complete:true,from:sessions[0],to:sessions.at(-1),symbols:['TEST.AX','VAS.AX']}))};
  return {config,data};
}
test('incomplete data blocks evaluation; registered trials are reused and assessment seals search',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'foundry-campaign-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const {config,data}=fixture();
  const source='export function proposeTrade() { return null; }';
  const candidate={family:'etf-trend' as const,search:0,cutoff:2019,variant:0,origin:'baseline' as const,reason:'synthetic baseline'};
  const incomplete=await createCampaign(dir,config,{...data,cashReturns:{}},source);
  await assert.rejects(evaluateCandidate(dir,incomplete,candidate),/incomplete/);
  const id=await createCampaign(dir,config,data,source);
  assert.deepEqual((await loadCampaign(dir,id)).campaign.limitations,[]);
  const first=await evaluateCandidate(dir,id,candidate);
  const repeat=await evaluateCandidate(dir,id,candidate);
  assert.equal(first.identity,repeat.identity);
  assert.equal((await events(dir,id)).filter(e=>e.type==='evaluation-started').length,1);
  await assert.rejects(assess(dir,id),/Incomplete budget/);
  await evaluateCandidate(dir,id,{...candidate,family:'etf-momentum'});
  await evaluateCandidate(dir,id,{...candidate,family:'asx-support',source});
  const report=await assess(dir,id);assert.match(report,/^[a-f0-9]{64}$/);
  await assert.rejects(evaluateCandidate(dir,id,candidate),/sealed/);
  await assert.rejects(assess(dir,id),/sealed/);
});

test('audit PBO accepts a finite log-excess return from a 70 percent daily loss',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'foundry-audit-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const {config,data}=fixture();
  const id=await createCampaign(dir,config,data,'export function proposeTrade() { return null; }');
  const {campaign,root}=await loadCampaign(dir,id);
  const base=evaluation('cash',campaign,data,'2019-01-01','2019-12-31');
  const flat=base.matched.daily.slice(0,32);
  const loss=flat.map((p,i)=>({...p,value:i===0?-.7:0,capital:p.capital*.3,cash:p.cash*.3}));
  const outputs=[];
  for(const [family,daily] of [['etf-trend',loss],['etf-momentum',flat]] as const){
    const result=await putManifest(root,{...base,candidate:null,stage:'retrospective-assessment',
      matched:{...base.matched,daily},benchmark:{...base.benchmark,daily:flat},
      actual:{...base.actual,daily},stress:{...base.stress,daily}});
    outputs.push({family,search:0,cutoff:2019,candidate:null,result});
  }
  const sealed=await putManifest(root,{outputs});
  await recordEvent(root,{type:'campaign-sealed',campaign:id,result:sealed});
  const report=await getManifest<{pbo:CscvReport}>(root,await audit(dir,id));
  assert.ok(Math.log1p(loss[0].value)<-1);
  assert.equal(report.pbo.status,'available');
  assert.equal(report.pbo.returnDomain,'log_excess');
  assert.equal(report.pbo.splits,70);
  const expected=cscv({'etf-trend/0':loss.map(p=>Math.log1p(p.value)), 'etf-momentum/0':flat.map(p=>Math.log1p(p.value))},
    {blocks:8,metric:'mean_return',returnDomain:'log_excess',dates:flat.map(p=>p.date)});
  assert.deepEqual(report.pbo,expected);
});
