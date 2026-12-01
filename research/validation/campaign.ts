// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { proposeWithPi } from "./proposer.js";
import { readFile, readdir, mkdir, rm, writeFile, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { digest, canonical, putObject, putManifest, getObject, getManifest, recordEvent, readEvents } from '../../src/evidence.js';
import { isolatedWorker } from '../../src/isolation.js';
import { simulate, type SimulationResult } from '../engine/validation-portfolio.js';
import { validateConfig, validateData, through } from './data.js';
import { makePolicy, type Comparator } from './policies.js';
import { annualized, pairedBootstrap, riskScales, deflatedSharpe, mean, variance } from './statistics.js';
import { cscv } from '../trade-long/cscv.js';
import type { Campaign, CampaignConfig, Candidate, Dataset, Family } from './types.js';
export interface FrozenCampaign extends Campaign { baselineSource?: string }
interface Event { type:string; campaign:string; candidate?:string; family?:Family; cutoff?:number; search?:number; variant?:number; result?:string; error?:string; [key:string]:unknown }
interface Evaluation { candidate:string; start:string; end:string; actual:SimulationResult; matched:SimulationResult; benchmark:SimulationResult; stress:SimulationResult; metric:number; passed:boolean; stage:string }
export const evidenceRoot=(workspace:string)=>path.join(workspace,'.validation');
const softwareRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
async function software(store:string):Promise<string> {
  const files:Record<string,string>={};
  const visit=async(rel:string):Promise<void>=>{
    for(const e of await readdir(path.join(softwareRoot,rel),{withFileTypes:true})) {
      if(e.name==='__pycache__'||e.name==='node_modules')continue;
      const name=path.posix.join(rel,e.name);
      if(e.isDirectory())await visit(name);
      else if(/\.(ts|mjs|sh|py)$/.test(e.name))files[name]=await putObject(store,await readFile(path.join(softwareRoot,name)));
    }
  };
  for(const dir of ['src','research/engine','research/validation'])await visit(dir);
  for(const name of ['package.json','pnpm-lock.yaml','research/trade-long/cscv.ts','scripts/validation.ts'])files[name]=await putObject(store,await readFile(path.join(softwareRoot,name)));
  return putManifest(store,{files,runtime:{node:process.version,v8:process.versions.v8,platform:process.platform,architecture:process.arch}});
}
export async function createCampaign(workspace:string,config:CampaignConfig,data:Dataset,source?:string):Promise<string> {
  validateConfig(config);const limitations=validateData(data,config);if(!source)limitations.push('Frozen ASX baseline source is missing.');const root=evidenceRoot(workspace);
  const campaign:FrozenCampaign={config,dataHash:await putManifest(root,data),softwareHash:await software(root),createdAt:new Date().toISOString(),stage:'retrospective',limitations,...(source?{baselineSource:await putObject(root,source)}:{})};
  const id=await putManifest(root,campaign);await recordEvent(root,{type:'campaign-created',campaign:id,limitations});return id;
}
export async function loadCampaign(workspace:string,id:string,verifySoftware=true):Promise<{campaign:FrozenCampaign;data:Dataset;root:string}> {
  const root=evidenceRoot(workspace);const campaign=await getManifest<FrozenCampaign>(root,id);
  if(verifySoftware&&await software(root)!==campaign.softwareHash)throw new Error('Software changed after freeze. Restore its archive or start a new campaign.');
  return {campaign,data:await getManifest<Dataset>(root,campaign.dataHash),root};
}
export async function events(workspace:string,id:string):Promise<Event[]> {return (await readEvents<Event>(evidenceRoot(workspace))).filter(e=>e.campaign===id);}
export async function campaignLock<T>(root:string,id:string,fn:()=>Promise<T>):Promise<T> {
  if(!/^[a-f0-9]{64}$/.test(id))throw new Error('Invalid campaign identity');
  const dir=path.join(root,`lock-${id}`);await mkdir(dir);try{return await fn();}finally{await rm(dir,{recursive:true});}
}
function simulatePair(candidate:Candidate|Comparator,config:CampaignConfig,data:Dataset,start:string,end:string,source?:string,costFactor=1,liquidate=true) {
  const c={...config,brokerage:config.brokerage*costFactor,slippageBps:config.slippageBps*costFactor};
  const options={start,end,initialCapital:c.initialCapital,brokerage:c.brokerage,slippageBps:c.slippageBps,riskFraction:c.riskFraction,maxPositions:c.maxPositions,minTradedValue:c.minTradedValue};
  const bounded=through(data,end);
  const run=(s:string,riskScale?:Record<string,number>,closeAtEnd=liquidate)=>simulate(bounded,{...options,start:s,riskScale,liquidate:closeAtEnd},makePolicy(candidate,c,bounded,source));
  const actual=run(start);
  const family=typeof candidate==='string'?candidate:candidate.family;
  const needed=family==='vas'?['VAS.AX']:(family==='equal-weight'||family.startsWith('etf-'))?c.etfs:[];
  const firstCommon=needed.map(s=>bounded.symbols[s]?.[0]?.date??end).sort().at(-1)??bounded.sessions[0];
  const shadow=run(bounded.sessions.find(d=>d>=firstCommon)??start,undefined,false);
  const scales=riskScales(shadow.daily,c.volatilityLookback,c.targetVolatility);
  const matched=run(start,scales);
  return {actual,matched};
}
export function evaluation(candidate:Candidate|Comparator,campaign:FrozenCampaign,data:Dataset,start:string,end:string,source?:string,liquidate=true):Omit<Evaluation,'candidate'> {
  const c=campaign.config;
  const base=simulatePair(candidate,c,data,start,end,source,1,liquidate);
  const benchmark=simulatePair(c.benchmark,c,data,start,end,undefined,1,liquidate).matched;
  const stress=simulatePair(candidate,c,data,start,end,source,2,liquidate).actual;
  const metric=annualized(base.matched.daily.map(p=>p.value))-annualized(benchmark.daily.map(p=>p.value));
  return {start,end,...base,benchmark,stress,metric,passed:base.actual.maxDrawdown<=c.maxDrawdown&&stress.maxDrawdown<=c.maxDrawdown,stage:'development'};
}
function validateCandidate(candidate:Candidate,c:CampaignConfig) {
  if(!['asx-support','etf-trend','etf-momentum'].includes(candidate.family))throw new Error('Fixed comparators cannot be optimized');
  if(!c.assessmentYears.includes(candidate.cutoff)||!Number.isInteger(candidate.search)||candidate.search<0||candidate.search>=c.independentSearches||!Number.isInteger(candidate.variant)||candidate.variant<0||candidate.variant>=c.variantsPerSearch||!candidate.reason)throw new Error('Candidate outside frozen search budget');
  if(!['baseline','agent','manual','parameter'].includes(candidate.origin))throw new Error('Invalid trial origin');
  if(candidate.family==='asx-support'&&!candidate.source)throw new Error('ASX source required');
}
export async function evaluateCandidate(workspace:string,id:string,candidate:Candidate):Promise<{identity:string;result:Evaluation}> {
  const {campaign,data,root}=await loadCampaign(workspace,id);const c=campaign.config;validateCandidate(candidate,c);
  if(campaign.limitations.length)throw new Error(`Campaign inputs incomplete: ${campaign.limitations.join(' ')}`);
  const identity=await putManifest(root,{campaign:id,candidate});
  return campaignLock(root,id,async()=>{
    const prior=await events(workspace,id);if(prior.some(e=>e.type==='assessment-started'||e.type==='campaign-sealed'))throw new Error('Search is sealed');
    const duplicate=prior.find(e=>e.type==='evaluation-completed'&&e.candidate===identity);
    if(duplicate?.result){await recordEvent(root,{type:'computation-reused',campaign:id,candidate:identity,selectionChoice:false});return {identity,result:await getManifest<Evaluation>(root,duplicate.result)};}
    const trials=prior.filter(e=>e.type==='evaluation-started'&&e.family===candidate.family&&e.cutoff===candidate.cutoff&&e.search===candidate.search);
    if(trials.length>=c.variantsPerSearch||trials.some(e=>e.variant===candidate.variant))throw new Error('Search budget/slot exhausted, including failed attempts');
    await recordEvent(root,{type:'evaluation-started',campaign:id,candidate:identity,family:candidate.family,cutoff:candidate.cutoff,search:candidate.search,variant:candidate.variant,origin:candidate.origin});
    try {
      if(candidate.variant===0&&candidate.family==='asx-support'&&(candidate.forecastMode==='absent'||!campaign.baselineSource||digest(candidate.source!)!==campaign.baselineSource))throw new Error('First ASX variant must match the frozen baseline');
      if(candidate.variant===0&&candidate.family!=='asx-support'&&(candidate.source||Object.keys(candidate.parameters??{}).length))throw new Error('First ETF variant must be the default rule');
      const start=`${candidate.cutoff-2}-01-01`,end=`${candidate.cutoff-1}-12-31`;
      if(candidate.auditNeighbors && (candidate.auditNeighbors.length!==2||candidate.auditNeighbors.some(n=>!n.label||!n.source)))throw new Error('Provide exactly two preregistered source neighbors');
      const result:Evaluation={candidate:identity,...evaluation(candidate,campaign,through(data,end),start,end)};
      const resultHash=await putManifest(root,result);
      await recordEvent(root,{type:'evaluation-completed',campaign:id,candidate:identity,result:resultHash,family:candidate.family,cutoff:candidate.cutoff,search:candidate.search});
      return {identity,result};
    }catch(error){await recordEvent(root,{type:'evaluation-failed',campaign:id,candidate:identity,error:String(error)});throw error;}
  });
}
/** Adapter contract: command reads request.json and writes candidate.json in /work.
 * The adapter gets training rows, inner-validation feedback, and the active search only.
 * Network and host files are absent. A local model/server bridge must honor that boundary.
 */
export async function search(workspace:string,id:string,family:Exclude<Family,'timesfm'>,cutoff:number,searchIndex:number,command:string[]):Promise<void> {
  const {campaign,data,root}=await loadCampaign(workspace,id);const c=campaign.config;
  if(campaign.limitations.length)throw new Error(campaign.limitations.join(' '));
  const agent=c.agent;
  if(!agent)throw new Error('Configure and freeze a pi model or isolated adapter before AutoResearch');
  if(command.length&&(agent.kind!=='isolated'||canonical(command)!==canonical(agent.command)))throw new Error('Agent command differs from frozen configuration');
  const baseline=campaign.baselineSource?(await getObject(root,campaign.baselineSource)).toString():undefined;
  validateCandidate({family,cutoff,search:searchIndex,variant:0,origin:'baseline',reason:'Baseline',source:baseline},c);
  for(let variant=0;variant<c.variantsPerSearch;variant++) {
    const current=await events(workspace,id);
    if(current.some(e=>e.type==='evaluation-started'&&e.family===family&&e.cutoff===cutoff&&e.search===searchIndex&&e.variant===variant))continue;
    let candidate:Candidate={family,cutoff,search:searchIndex,variant,origin:variant===0?'baseline':'agent',reason:variant===0?'Frozen baseline':'Structural proposal',...(family==='asx-support'?{source:baseline}:{})};
    if(variant>0) {
      const work=await mkdtemp(path.join(tmpdir(),'foundry-development-'));
      try {
        const feedback=[];
        for(const event of current.filter(e=>e.type==='evaluation-completed'&&e.family===family&&e.cutoff===cutoff&&e.search===searchIndex)){
          const result=await getManifest<Evaluation>(root,event.result!);const item=await getManifest<{candidate:Candidate}>(root,event.candidate!);
          feedback.push({candidate:item.candidate,metric:result.metric,passed:result.passed});
        }
        await writeFile(path.join(work,'request.json'),canonical({hypothesis:c.hypotheses[family],candidate,training:through(data,`${cutoff-3}-12-31`),feedback,contract:'Write candidate.json; one structural claim; deterministic standalone TypeScript; no imports. ETFs export targetWeights(observation); ASX export proposeTrade(history, market).'}));
        if(agent.kind==='pi')await proposeWithPi(work,agent.model,agent.timeoutMs);
        else {
          for(const [name,contents] of Object.entries(agent.files)){
            if(!/^[a-zA-Z0-9_.-]+$/.test(name))throw new Error('Adapter files must be plain filenames');
            await writeFile(path.join(work,name),contents,{mode:0o500});
          }
          await isolatedWorker(work,agent.command,agent.timeoutMs);
        }
        const proposedText=await readFile(path.join(work,'candidate.json'),'utf8');
        await recordEvent(root,{type:'agent-proposal',campaign:id,family,cutoff,search:searchIndex,variant,request:await putObject(root,await readFile(path.join(work,'request.json'))),response:await putObject(root,proposedText)});
        const proposed=JSON.parse(proposedText);
        candidate={...proposed,family,cutoff,search:searchIndex,variant,origin:'agent'};
      } catch(error) {
        await campaignLock(root,id,async()=>{await recordEvent(root,{type:'evaluation-started',campaign:id,family,cutoff,search:searchIndex,variant,origin:'agent'});await recordEvent(root,{type:'evaluation-failed',campaign:id,family,cutoff,search:searchIndex,variant,error:String(error)});});
        continue;
      } finally {await rm(work,{recursive:true,force:true});}
    }
    try {await evaluateCandidate(workspace,id,candidate);}catch(error){
      const after=await events(workspace,id);
      if(after.some(e=>e.type==='evaluation-started'&&e.family===family&&e.cutoff===cutoff&&e.search===searchIndex&&e.variant===variant))continue;
      throw error;
    }
  }
}
export async function assess(workspace:string,id:string):Promise<string> {
  const {campaign,data,root}=await loadCampaign(workspace,id);const c=campaign.config;
  if(campaign.limitations.length)throw new Error(`Cannot assess incomplete inputs: ${campaign.limitations.join(' ')}`);
  return campaignLock(root,id,async()=>{
    const history=await events(workspace,id);
    if(history.some(e=>e.type==='campaign-sealed'))throw new Error('Campaign already sealed');
    if(history.some(e=>e.type==='assessment-started'))throw new Error('Interrupted assessment is sealed against further search. Start a separately registered replication.');
    const groups:Array<{family:Exclude<Family,'timesfm'>;cutoff:number;search:number;winner:Event|null}>=[];
    for(const cutoff of c.assessmentYears)for(const family of ['asx-support','etf-trend','etf-momentum'] as const)for(let search=0;search<c.independentSearches;search++) {
      const started=history.filter(e=>e.type==='evaluation-started'&&e.family===family&&e.cutoff===cutoff&&e.search===search);
      if(started.length!==c.variantsPerSearch||new Set(started.map(e=>e.variant)).size!==c.variantsPerSearch)throw new Error(`Incomplete budget: ${family}/${cutoff}/${search}`);
      const completed=history.filter(e=>e.type==='evaluation-completed'&&e.family===family&&e.cutoff===cutoff&&e.search===search);
      const ranked=[];
      for(const event of completed){const result=await getManifest<Evaluation>(root,event.result!);if(result.passed)ranked.push({event,metric:result.metric});}
      ranked.sort((a,b)=>b.metric-a.metric||a.event.candidate!.localeCompare(b.event.candidate!));
      groups.push({family,cutoff,search,winner:ranked[0]?.event??null});
    }
    await recordEvent(root,{type:'assessment-started',campaign:id,selections:groups.map(g=>({...g,winner:g.winner?.candidate??null}))});
    const outputs:Array<{family:string;cutoff:number;search:number;candidate:string|null;result:string}> = [];
    for(const g of groups){
      const candidate=g.winner? (await getManifest<{candidate:Candidate}>(root,g.winner.candidate!)).candidate : 'cash';
      const result={...evaluation(candidate,campaign,data,`${g.cutoff}-01-01`,`${g.cutoff}-12-31`),candidate:g.winner?.candidate??null,stage:'retrospective-assessment'};
      outputs.push({...g,candidate:result.candidate,result:await putManifest(root,result)});
    }
    const source=campaign.baselineSource?(await getObject(root,campaign.baselineSource)).toString():undefined;
    const comparators:Array<{name:string;cutoff:number;result?:string;limitation?:string}>=[];
    for(const cutoff of c.assessmentYears)for(const name of ['cash','vas','equal-weight','timesfm','asx-no-forecast','asx-veto'] as const) {
      if(name==='timesfm'&&(!data.forecasts||!data.model)){comparators.push({name,cutoff,limitation:'Pinned forecasts missing'});continue;}
      if(name.startsWith('asx-')&&!source){comparators.push({name,cutoff,limitation:'Saved baseline source missing'});continue;}
      const result={...evaluation(name,campaign,data,`${cutoff}-01-01`,`${cutoff}-12-31`,source),stage:'fixed-retrospective-comparator'};
      comparators.push({name,cutoff,result:await putManifest(root,result)});
    }
    // Output is revealed only after every selection and assessment is finished.
    const report=await putManifest(root,{campaign:id,stage:'retrospective-assessment',outputs,comparators,qualification:'inconclusive',limitations:['Historical replay is not unseen forward evidence.','Run the separate audit before selecting finalists.']});
    await recordEvent(root,{type:'campaign-sealed',campaign:id,result:report});return report;
  });
}
// PBO over the synchronous daily log-excess-return matrix. Paths whose search
// calendars differ cannot be recombined; report it rather than fabricate.
function auditPbo(series:Record<string,number[]>,dates:Record<string,string[]>){
  const names=Object.keys(series);
  if(names.length===0)return null;
  const first=dates[names[0]];
  if(names.some(n=>dates[n].length!==first.length||dates[n].some((d,i)=>d!==first[i]))){
    return {status:'unavailable',probability:null,reason:'Candidate matrices are not synchronous (block dates differ)'};
  }
  try{return cscv(series,{blocks:8,metric:'mean_return',dates:first,returnDomain:'log_excess'});}
  catch(error){return {status:'unavailable',probability:null,reason:error instanceof Error?error.message:String(error)};}
}
export async function audit(workspace:string,id:string):Promise<string> {
  const {campaign,data,root}=await loadCampaign(workspace,id);const c=campaign.config;const history=await events(workspace,id);
  const sealed=history.find(e=>e.type==='campaign-sealed');if(!sealed?.result)throw new Error('Complete and seal assessment before auditing');
  const report=await getManifest<{outputs:Array<{family:Family;search:number;cutoff:number;candidate:string|null;result:string}>}>(root,sealed.result);
  const paths=new Map<string,Evaluation[]>();
  for(const output of report.outputs){const key=`${output.family}/${output.search}`;const values=paths.get(key)??[];values.push(await getManifest<Evaluation>(root,output.result));paths.set(key,values);}
  const results=[];const pboSeries:Record<string,number[]>={};const pboDates:Record<string,string[]>={};
  for(const [name,periods] of paths){
    periods.sort((a,b)=>a.start.localeCompare(b.start));const returns=periods.flatMap(p=>p.matched.daily),benchmark=periods.flatMap(p=>p.benchmark.daily);
    const excess=returns.map((p,i)=>Math.log1p(p.value)-Math.log1p(benchmark[i].value));
    pboSeries[name]=excess;pboDates[name]=returns.map(p=>p.date);
    const interval=pairedBootstrap(returns,benchmark,c.bootstrapSamples,c.blockLength,.05/(c.maximumFinalists*c.reviewMonths.length));
    const compoundDrawdown=(which:'actual'|'stress')=>{let equity=1,peak=1,drawdown=0;for(const p of periods)for(const row of p[which].daily){equity*=1+row.value;peak=Math.max(peak,equity);drawdown=Math.max(drawdown,(peak-equity)/peak);}return drawdown;};
    const worstDrawdown=Math.max(compoundDrawdown('actual'),compoundDrawdown('stress'));
    const years=periods.map(p=>({year:p.start.slice(0,4),advantage:p.metric}));
    const bestYear=[...years].sort((a,b)=>b.advantage-a.advantage)[0];
    const withoutBest=periods.filter(p=>!p.start.startsWith(bestYear.year));
    results.push({name,interval,worstDrawdown,yearly:years,removeBestYear:withoutBest.length?annualized(withoutBest.flatMap(p=>p.matched.daily.map(x=>x.value)))-annualized(withoutBest.flatMap(p=>p.benchmark.daily.map(x=>x.value))):null,qualification:worstDrawdown>c.maxDrawdown?'failed':'inconclusive'});
  }
  // Multiplicity accounting includes intermediate trials, failures and fixed comparators.
  const trialCount=history.filter(e=>e.type==='evaluation-started').length+3;
  const latest=Math.max(...c.assessmentYears);
  const latestTrials=[];
  for(const event of history.filter(e=>e.type==='evaluation-completed'&&e.cutoff===latest))latestTrials.push(await getManifest<Evaluation>(root,event.result!));
  const sharpes=latestTrials.map(r=>{const x=r.matched.daily.map(p=>p.value-(data.cashReturns[p.date]??0));return mean(x)/(Math.sqrt(variance(x))||Infinity);});
  const dsr=latestTrials.map((r,i)=>({candidate:r.candidate,sharpe:sharpes[i],conservative:deflatedSharpe(r.matched.daily.map(p=>p.value-data.cashReturns[p.date]),sharpes,trialCount),lowerTrialAssumption:deflatedSharpe(r.matched.daily.map(p=>p.value-data.cashReturns[p.date]),sharpes,Math.max(2,c.independentSearches*3))}));
  // Audits never feed the search metric. Neighbors are predetermined ±1 month
  // for ETF rules. Source-based structural rules need declared neighbor artifacts.
  const robustness=[];
  for(const output of report.outputs){
    if(!output.candidate)continue;
    const {candidate}=await getManifest<{candidate:Candidate}>(root,output.candidate);
    const original=await getManifest<Evaluation>(root,output.result);
    let neighbors:unknown='inconclusive: source-based rule requires preregistered neighbor implementations';
    if(candidate.auditNeighbors?.length){
      neighbors=candidate.auditNeighbors.map(n=>{const r=evaluation({...candidate,source:n.source},campaign,data,original.start,original.end);return {label:n.label,advantage:r.metric,passed:r.passed};});
    } else if(candidate.family!=='asx-support'&&!candidate.source){
      const base=candidate.parameters?.months??(candidate.family==='etf-trend'?10:12);
      neighbors=[-1,1].map(delta=>{const alternative={...candidate,parameters:{...candidate.parameters,months:base+delta}};const r=evaluation(alternative,campaign,data,original.start,original.end);return {months:base+delta,advantage:r.metric,passed:r.passed};});
    }
    const pnl=new Map<string,number>();for(const t of original.actual.taxLots)pnl.set(t.symbol,(pnl.get(t.symbol)??0)+t.proceeds-t.cost);
    const bestStock=[...pnl].sort((a,b)=>b[1]-a[1])[0]?.[0];
    let removeBestStock:unknown=null;
    if(bestStock){const reduced={...campaign,config:{...c,stocks:c.stocks.filter(s=>s!==bestStock),etfs:c.etfs.filter(s=>s!==bestStock)}};
      if(candidate.family==='asx-support'||reduced.config.etfs.length){const r=evaluation(candidate,reduced,data,original.start,original.end);removeBestStock={symbol:bestStock,advantage:annualized(r.matched.daily.map(p=>p.value))-annualized(original.benchmark.daily.map(p=>p.value)),passed:r.passed};}}
    const bull=original.benchmark.daily.filter(p=>p.value>=0).map(p=>p.date),bullSet=new Set(bull);
    const regime={upDays:original.matched.daily.filter(p=>bullSet.has(p.date)).reduce((a,p)=>a+p.value,0),downDays:original.matched.daily.filter(p=>!bullSet.has(p.date)).reduce((a,p)=>a+p.value,0),description:'Descriptive sum on benchmark up/down sessions; no regime tuning.'};
    robustness.push({candidate:output.candidate,neighbors,removeBestStock,regime,breakEvenAdditionalCostBps:original.actual.turnover>0?(original.actual.finalCapital-c.initialCapital)/(original.actual.turnover*c.initialCapital)*10000:null,breakEvenMethod:'First-order extra cost per dollar traded; not a rerun or tax estimate.'});
  }
  const hash=await putManifest(root,{campaign:id,stage:'audit',results,pbo:auditPbo(pboSeries,pboDates),pboMethod:'Bailey et al. Algorithm 2.3 over synchronous daily log-excess-return series; duplicate paths excluded. Remainder sessions excluded from PBO only.',deflatedSharpe:dsr,trialCount,robustness,qualification:'inconclusive',limitations:['Forward evidence is required.','Effective independent trial count is unknown; DSR shows a range of assumptions.','Parameter-neighbor evidence for source-based strategies must be provided before qualification.','Block bootstrap is conditional on observed history and cannot rule out a new regime.']});
  await recordEvent(root,{type:'audit-completed',campaign:id,result:hash});return hash;
}
