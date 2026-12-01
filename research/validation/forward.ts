import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonical, getManifest, getObject, putManifest, recordEvent } from '../../src/evidence.js';
import { events, loadCampaign, evaluation, campaignLock, evidenceRoot } from './campaign.js';
import { validateData } from './data.js';
import { pairedBootstrap } from './statistics.js';
import type { Candidate, Family, Dataset } from './types.js';
interface Freeze { campaign:string; candidate:string; family:Family; frozenAt:string; sourceHash?:string; paperOnly:true; maximumFinalists:number; softwareHash:string; config:unknown }
export interface ForwardObservation {
  date:string; observedAt:string; source:string; sourceRecordHash:string;
  actualReturn:number; matchedReturn:number; benchmarkReturn:number; stressedReturn:number;
  signals:unknown[]; fills:unknown[];
}
async function freezeInternal(workspace:string,id:string,candidateId:string):Promise<string> {
  const {campaign,root,data}=await loadCampaign(workspace,id);const history=await events(workspace,id);
  if(!history.some(e=>e.type==='audit-completed'))throw new Error('Complete the audit before freezing a finalist');
  let candidate:Candidate;
  if(candidateId==='timesfm'){
    if(!data.forecasts||!data.model?.revision)throw new Error('Pinned forecasts required');
    candidate={family:'timesfm',cutoff:Math.max(...campaign.config.assessmentYears),search:0,variant:0,reason:'Fixed comparator',origin:'baseline'};
    candidateId=await putManifest(root,{campaign:id,candidate,model:data.model});
  }else{
    const archived=await getManifest<{campaign:string;candidate:Candidate}>(root,candidateId);
    if(archived.campaign!==id)throw new Error('Candidate belongs to a different campaign');candidate=archived.candidate;
    const sealed=history.find(e=>e.type==='campaign-sealed');
    const report=await getManifest<{outputs:Array<{candidate:string|null}>}>(root,sealed!.result!);
    if(!report.outputs.some(o=>o.candidate===candidateId))throw new Error('Only assessed selections may become finalists');
  }
  const prior=history.filter(e=>e.type==='forward-frozen');
  if(prior.length>=campaign.config.maximumFinalists||prior.some(e=>e.family===candidate.family))throw new Error('Finalist limit reached for campaign/family');
  const frozen:Freeze={campaign:id,candidate:candidateId,family:candidate.family,frozenAt:new Date().toISOString(),paperOnly:true,maximumFinalists:campaign.config.maximumFinalists,softwareHash:campaign.softwareHash,config:campaign.config};
  const hash=await putManifest(root,frozen);
  // Exclusive directory also rejects simultaneous freezes of the same family.
  const dir=path.join(root,'exports',id,candidate.family);await mkdir(dir,{recursive:true});
  await writeFile(path.join(dir,'freeze.json'),canonical({hash,...frozen}),{flag:'wx'});
  await writeFile(path.join(dir,'candidate.json'),canonical(candidate),{flag:'wx'});
  if(candidate.source)await writeFile(path.join(dir,'strategy.ts'),candidate.source,{flag:'wx'});
  await writeFile(path.join(dir,'README.md'),'Paper research only. Bind every execution record to freeze.json hash. ETF/TimesFM policies require the archived validation engine; a JSON policy is not a drop-in signal service. Before production, independently confirm model/data rights and execution parity.\n',{flag:'wx'});
  await recordEvent(root,{type:'forward-frozen',campaign:id,candidate:candidateId,family:candidate.family,freeze:hash,exportDirectory:dir});return hash;
}
async function importForwardInternal(workspace:string,id:string,freezeId:string,observations:ForwardObservation[]):Promise<void> {
  const {campaign,root}=await loadCampaign(workspace,id,false);const frozen=await getManifest<Freeze>(root,freezeId);
  if(frozen.campaign!==id)throw new Error('Freeze/campaign mismatch');
  const history=await events(workspace,id);
  if(!history.some(e=>e.type==='forward-frozen'&&e.freeze===freezeId))throw new Error('Unknown finalist freeze');
  const existing=new Set(history.filter(e=>e.type==='forward-observation'&&e.freeze===freezeId).map(e=>String(e.date)));
  const now=new Date().toISOString();let last=[...existing].sort().at(-1)??'';
  for(const o of observations){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(o.date)||o.date<=frozen.frozenAt.slice(0,10)||o.date>=now.slice(0,10)||o.date<=last||existing.has(o.date)||!o.source||!/^[a-f0-9]{64}$/.test(o.sourceRecordHash)||o.observedAt<frozen.frozenAt||o.observedAt>now||Date.now()-new Date(o.observedAt).getTime()>72*60*60*1000||!Number.isFinite(new Date(o.observedAt).getTime())||!o.observedAt.startsWith(o.date)||![o.actualReturn,o.matchedReturn,o.benchmarkReturn,o.stressedReturn].every(v=>Number.isFinite(v)&&v>-1)||!Array.isArray(o.signals)||!Array.isArray(o.fills))throw new Error(`Invalid, duplicate or pre-freeze observation: ${o.date}`);
    last=o.date;
  }
  for(const o of observations){const result=await putManifest(root,o);await recordEvent(root,{type:'forward-observation',campaign:id,freeze:freezeId,date:o.date,result,policy:campaign.softwareHash});}
}
async function reviewInternal(workspace:string,id:string,freezeId:string,month:number):Promise<string> {
  const {campaign,root}=await loadCampaign(workspace,id,false);const c=campaign.config;const frozen=await getManifest<Freeze>(root,freezeId);
  if(frozen.campaign!==id||!c.reviewMonths.includes(month))throw new Error('Review is not preregistered');
  const deadline=new Date(frozen.frozenAt);deadline.setUTCMonth(deadline.getUTCMonth()+month);
  if(new Date()<deadline)throw new Error(`Review is due ${deadline.toISOString()}`);
  const history=await events(workspace,id);
  if(history.some(e=>e.type==='forward-review'&&e.freeze===freezeId&&e.month===month))throw new Error('Formal review already recorded');
  const observations:ForwardObservation[]=[];
  for(const e of history.filter(e=>e.type==='forward-observation'&&e.freeze===freezeId&&String(e.date)<=deadline.toISOString().slice(0,10)))observations.push(await getManifest<ForwardObservation>(root,e.result!));
  observations.sort((a,b)=>a.date.localeCompare(b.date));
  const interval=observations.length?pairedBootstrap(observations.map(o=>({date:o.date,value:o.matchedReturn})),observations.map(o=>({date:o.date,value:o.benchmarkReturn})),c.bootstrapSamples,c.blockLength,.05/(c.maximumFinalists*c.reviewMonths.length)):null;
  const drawdown=(key:'actualReturn'|'stressedReturn')=>{let cap=1,peak=1,dd=0;for(const o of observations){cap*=1+o[key];peak=Math.max(peak,cap);dd=Math.max(dd,(peak-cap)/peak);}return dd;};
  const dd=Math.max(drawdown('actualReturn'),drawdown('stressedReturn'));
  // Imported rows alone cannot establish complete coverage, execution parity or
  // audit closure. They provide a review packet, not an automatic live promotion.
  const limitations=['Execution-system reconciliation and complete session coverage require independent evidence.','Source timestamps are supplied by the execution system; receipt hashes do not certify historical truth.'];
  if(observations.length<month*18)limitations.push('Forward sample is incomplete.');
  const reconciled=history.find(e=>e.type==='forward-reconciled'&&e.freeze===freezeId&&String(e.end)>=deadline.toISOString().slice(0,10));
  const audits=history.filter(e=>e.type==='audit-completed');
  const auditReport=audits.length?await getManifest<{results:Array<{name:string;removeBestYear:number|null;worstDrawdown:number}>;robustness:Array<{candidate:string;neighbors:unknown;removeBestStock:unknown}>}>(root,audits.at(-1)!.result!):null;
  const candidateAudits=auditReport?.robustness.filter(r=>r.candidate===frozen.candidate)??[];
  const neighborEvidence=frozen.family==='timesfm'||candidateAudits.length>0&&candidateAudits.every(r=>Array.isArray(r.neighbors)&&r.neighbors.every((n:any)=>n.passed&&n.advantage>0)&&Boolean(r.removeBestStock&&(r.removeBestStock as any).passed&&(r.removeBestStock as any).advantage>0));
  if(!neighborEvidence)limitations.push('Preregistered parameter-neighbor audit is missing or failed.');
  if(reconciled)limitations.shift();
  const familyPaths=auditReport?.results.filter(r=>r.name.startsWith(frozen.family+'/'))??[];
  const yearEvidence=frozen.family==='timesfm'||familyPaths.length>0&&familyPaths.every(r=>r.removeBestYear!==null&&r.removeBestYear>0&&r.worstDrawdown<=c.maxDrawdown);
  if(!yearEvidence)limitations.push('Best-year removal or compounded historical drawdown audit failed.');
  const complete=Boolean(reconciled&&neighborEvidence&&yearEvidence&&observations.length>=month*18);
  const statisticalCriteriaMet=Boolean(interval&&interval.advantage>=c.minimumAdvantage&&interval.lower>0&&dd<=c.maxDrawdown);
  const outcome=dd>c.maxDrawdown?'failed':complete&&statisticalCriteriaMet?'promising':'inconclusive';
  const report=await putManifest(root,{campaign:id,freeze:freezeId,month,observations:observations.length,interval,maxDrawdown:dd,outcome,statisticalCriteriaMet,limitations});
  await recordEvent(root,{type:'forward-review',campaign:id,freeze:freezeId,month,result:report});return report;
}

/** Reconcile forward observations against the frozen rules and supplied raw
 * session data. This validates paper execution parity, never model rights. */
async function reconcileForwardInternal(workspace:string,id:string,freezeId:string,data:Dataset):Promise<string> {
  const {campaign,root,data:original}=await loadCampaign(workspace,id);
  const frozen=await getManifest<Freeze>(root,freezeId);
  if(frozen.campaign!==id)throw new Error('Freeze/campaign mismatch');
  const limitations=validateData(data,campaign.config);
  if(limitations.length)throw new Error(`Incomplete forward data: ${limitations.join(' ')}`);
  for(const [date,value] of Object.entries(original.cashReturns))if(data.cashReturns[date]!==value)throw new Error('Historical cash-rate snapshot changed');
  for(const [symbol,bars] of Object.entries(original.symbols)){
    const current=new Map(data.symbols[symbol]?.map(b=>[b.date,b]));
    if(bars.some(b=>canonical(current.get(b.date))!==canonical(b)))throw new Error('Historical price snapshot changed; a new campaign is required');
  }
  if(canonical(data.model)!==canonical(original.model))throw new Error('Forecast model configuration changed');
  const history=await events(workspace,id);
  const observations:ForwardObservation[]=[];
  for(const event of history.filter(e=>e.type==='forward-observation'&&e.freeze===freezeId))observations.push(await getManifest<ForwardObservation>(root,event.result!));
  observations.sort((a,b)=>a.date.localeCompare(b.date));
  if(!observations.length)throw new Error('No forward observations');
  const dates=data.sessions.filter(d=>d>frozen.frozenAt.slice(0,10)&&d<=observations.at(-1)!.date);
  if(canonical(dates)!==canonical(observations.map(o=>o.date)))throw new Error('Forward session coverage has gaps');
  const archived=await getManifest<{candidate:Candidate}>(root,frozen.candidate);
  const expected=evaluation(archived.candidate,campaign,data,dates[0],dates.at(-1)!,undefined,false);
  // Open positions remain marked to market; no artificial closing transaction.
  for(let i=0;i<observations.length;i++){
    const row=observations[i];
    for(const [key,result] of [['actualReturn',expected.actual],['matchedReturn',expected.matched],['benchmarkReturn',expected.benchmark],['stressedReturn',expected.stress]] as const)
      if(Math.abs(row[key]-result.daily[i].value)>1e-8)throw new Error(`Forward account mismatch: ${row.date} ${key}`);
    const fills=expected.actual.fills.filter(f=>f.date===row.date);
    if(canonical(row.fills)!==canonical(fills))throw new Error(`Forward fills mismatch: ${row.date}`);
  }
  const packet=await putManifest(root,{freeze:freezeId,data:await putManifest(root,data),dates,expected,observations});
  await recordEvent(root,{type:'forward-reconciled',campaign:id,freeze:freezeId,end:dates.at(-1),result:packet});return packet;
}

export const freeze=(workspace:string,id:string,candidate:string)=>campaignLock(evidenceRoot(workspace),id,()=>freezeInternal(workspace,id,candidate));
export const importForward=(workspace:string,id:string,freezeId:string,observations:ForwardObservation[])=>campaignLock(evidenceRoot(workspace),id,()=>importForwardInternal(workspace,id,freezeId,observations));
export const review=(workspace:string,id:string,freezeId:string,month:number)=>campaignLock(evidenceRoot(workspace),id,()=>reviewInternal(workspace,id,freezeId,month));
export const reconcileForward=(workspace:string,id:string,freezeId:string,data:Dataset)=>campaignLock(evidenceRoot(workspace),id,()=>reconcileForwardInternal(workspace,id,freezeId,data));
