// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { verifiedCandidate } from "../research/trade-long/candidate-evidence.js";
import { validateConfig, validateData } from "../research/validation/data.js";
import { loadTimesfmFeatures } from "./timesfm-features.js";
import { readFile, writeFile, mkdir, mkdtemp, rename, rm, lstat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCampaign, evaluateCandidate, assess, audit, search, events, loadCampaign, evidenceRoot } from '../research/validation/campaign.js';
import { defaults, type Dataset, type CampaignConfig } from '../research/validation/types.js';
import { freeze, importForward, review, reconcileForward } from '../research/validation/forward.js';
import { getManifest, canonical, digest } from '../src/evidence.js';

import { importInputs, readPriceDatabase, requiredSymbols, type InputManifest } from '../research/validation/inputs.js';

const [command,...args]=process.argv.slice(2);const cwd=process.cwd();
const json=async(file:string)=>JSON.parse(await readFile(file,'utf8'));
async function prepare() {
  const existing=await json('autoresearch.config.json');
  const dir=path.resolve(cwd,args[0]??'.validation/draft');
  if(await lstat(dir).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;}))throw new Error(`Output already exists: ${dir}`);
  const manifestPath=path.resolve(args[1]??'validation.inputs.json');
  const manifest:InputManifest=await json(manifestPath).catch((e:NodeJS.ErrnoException)=>{if(!args[1]&&e.code==='ENOENT')return {schema:'validation-inputs.v1'};throw e;});
  const dbPath=path.resolve(existing.evaluation?.dbPath??'db/market.db');
  const config:CampaignConfig={...defaults,stocks:existing.evaluation?.symbols??[],
    brokerage:existing.executionCosts?.brokeragePerSide??defaults.brokerage,
    slippageBps:existing.executionCosts?.slippageBpsPerSide??defaults.slippageBps,
    agent:{kind:'pi',model:existing.agent?.model??'',timeoutMs:(existing.agent?.timeoutSeconds??600)*1000},...manifest.config};
  const symbols=readPriceDatabase(dbPath,requiredSymbols(config));
  const sessions=[...new Set(Object.values(symbols).flatMap(bs=>bs.map(b=>b.date)))].sort();
  const latest=Number(sessions.at(-1)?.slice(0,4));
  if(!manifest.config?.assessmentYears)config.assessmentYears=Array.from({length:Math.max(0,latest-2019)},(_,i)=>2019+i);
  validateConfig(config);
  const original=canonical(symbols), originalHash=digest(original);
  const data:Dataset={schema:'validation-data.v1',source:`Prepared source snapshots; legacy SQLite: ${dbPath}`,retrievedAt:new Date().toISOString(),actionsComplete:false,membershipComplete:false,sessions,symbols,membership:{},cashReturns:{},
    evidence:[{kind:'prices',source:`Legacy SQLite: ${dbPath}`,retrievedAt:new Date().toISOString(),sha256:originalHash}]};
  const stocks=config.stocks;
  if(existing.evaluation?.timesfm){
    const cfg={...existing.evaluation.timesfm,dbPath:path.resolve(existing.evaluation.timesfm.dbPath)};
    const forecastsDb=new DatabaseSync(cfg.dbPath,{readOnly:true});
    try {
      const row=forecastsDb.prepare('SELECT manifest FROM campaigns WHERE id=?').get(cfg.campaign);
      if(row){const manifest=JSON.parse(String(row.manifest));const ranges=manifest.config.ranges??[manifest.config.development];
        const features=loadTimesfmFeatures(cfg,stocks,ranges);
        data.forecasts=features.forecasts;
        data.model={name:manifest.config.model,revision:features.metadata.revision,context:manifest.config.context,stride:features.metadata.stride,inference:manifest.config.inference,inputFingerprint:features.metadata.inputFingerprint,license:'See pinned model license; research use only until rights independently confirmed',productionPermitted:false};
      }
    }finally{forecastsDb.close();}
  }
  const prepared=await importInputs(data,config,manifest,path.dirname(manifestPath));
  const best=await json('.autoresearch/best.json').catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;});
  const candidate=best?.artifactFile?await verifiedCandidate(cwd,best.artifactFile):null;
  if(!candidate){prepared.report.limitations.push('Frozen ASX baseline source is missing.');prepared.report.ready=false;}
  await mkdir(path.dirname(dir),{recursive:true});
  const stage=await mkdtemp(path.join(path.dirname(dir),'.prepare-'));
  try {
    if(candidate){await writeFile(path.join(stage,'baseline.ts'),candidate.strategy);await writeFile(path.join(stage,'baseline.md'),candidate.notes);}
    await mkdir(path.join(stage,'sources'));
    for(const [hash,contents] of Object.entries({...prepared.snapshots,[originalHash]:original}))await writeFile(path.join(stage,'sources',hash),contents);
    await writeFile(path.join(stage,'inputs.json'),JSON.stringify(manifest,null,2)+'\n');
    await writeFile(path.join(stage,'limitations.json'),JSON.stringify(prepared.report.limitations,null,2)+'\n');
    await writeFile(path.join(stage,'report.json'),JSON.stringify(prepared.report,null,2)+'\n');
    await writeFile(path.join(stage,'config.json'),JSON.stringify(config,null,2)+'\n');
    await writeFile(path.join(stage,'data.json'),canonical(prepared.data));
    // Reserve the destination before publishing, so concurrent preparations cannot overwrite it.
    await mkdir(dir);
    await rename(stage,dir);
    console.log(`Prepared ${dir}: ${prepared.report.changes.length} price updates, ${prepared.report.rejected.length} rejected rows, ${prepared.report.limitations.length} blockers. No campaign started.`);
  }finally{await rm(stage,{recursive:true,force:true});}
}

try {
  if(command==='prepare')await prepare();
  else if(command==='check-data'){const config=await json(args[0]);validateConfig(config);const issues=validateData(await json(args[1]),config);console.log(JSON.stringify({ready:issues.length===0,limitations:issues},null,2));if(issues.length)process.exitCode=1;}
  else if(command==='init')console.log(await createCampaign(cwd,await json(args[0]),await json(args[1]),args[2]?await readFile(args[2],'utf8'):undefined));
  else if(command==='evaluate'){const r=await evaluateCandidate(cwd,args[0],await json(args[1]));console.log(JSON.stringify({candidate:r.identity,metric:r.result.metric,passed:r.result.passed,stage:'development'},null,2));}
  else if(command==='search')await search(cwd,args[0],args[1] as any,Number(args[2]),Number(args[3]),args.slice(4));
  else if(command==='assess')console.log(await assess(cwd,args[0]));
  else if(command==='audit')console.log(await audit(cwd,args[0]));
  else if(command==='freeze')console.log(await freeze(cwd,args[0],args[1]));
  else if(command==='import-forward')await importForward(cwd,args[0],args[1],await json(args[2]));
  else if(command==='reconcile-forward')console.log(await reconcileForward(cwd,args[0],args[1],await json(args[2])));
  else if(command==='review')console.log(await review(cwd,args[0],args[1],Number(args[2])));
  else if(command==='show')console.log(JSON.stringify(await getManifest(evidenceRoot(cwd),args[0]),null,2));
  else if(command==='status'){
    const {campaign}=await loadCampaign(cwd,args[0],false);const history=await events(cwd,args[0]);
    console.log(JSON.stringify({campaign:args[0],stage:history.some(e=>e.type==='campaign-sealed')?'retrospective-assessment':'development',limitations:campaign.limitations,evaluations:history.filter(e=>e.type==='evaluation-started').length,failed:history.filter(e=>e.type==='evaluation-failed').length,forwardFinalists:history.filter(e=>e.type==='forward-frozen').length,qualifiedForLiveTrading:false},null,2));
  }else {
    console.log('research:validation prepare [OUTPUT_DIR] [INPUT_MANIFEST] | check-data CONFIG DATA | init CONFIG DATA [BASELINE_SOURCE] | status CAMPAIGN | evaluate CAMPAIGN CANDIDATE_JSON | search CAMPAIGN FAMILY YEAR SEARCH_INDEX COMMAND... | assess CAMPAIGN | audit CAMPAIGN | freeze CAMPAIGN CANDIDATE_OR_timesfm | import-forward CAMPAIGN FREEZE ROWS_JSON | reconcile-forward CAMPAIGN FREEZE DATA_JSON | review CAMPAIGN FREEZE MONTH | show OBJECT_HASH');
    if(command)process.exitCode=1;
  }
}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
