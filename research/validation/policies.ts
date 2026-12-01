// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { Script, createContext } from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import type { Policy, Order, Observation, PriceBar } from '../engine/validation-portfolio.js';
import type { CampaignConfig, Candidate, Dataset } from './types.js';

/** A deterministic strategy language boundary; OS isolation protects agent I/O. */
export function compile(source:string, entry='proposeTrade'):(...args:unknown[])=>any {
  let js=stripTypeScriptTypes(source,{mode:'strip'});
  if(/\bimport\s*(?:\(|[{'"*])|\brequire\s*\(|\bexport\s*\*/.test(js))throw new Error('Candidate must be standalone; imports are forbidden');
  js=js.replace(/\bexport\s+default\s+/g,'').replace(/\bexport\s+/g,'');
  const program=new Script(`"use strict"; Math.random=()=>{throw Error("Random strategies are forbidden")};\n${js}\nJSON.stringify(${entry}(...JSON.parse(__input)))`);
  return (...args:unknown[])=>{
    const context=createContext({__input:JSON.stringify(args),Date:undefined,process:undefined,fetch:undefined,console:undefined},{codeGeneration:{strings:false,wasm:false}});
    const value=program.runInContext(context,{timeout:100});
    return value===undefined?null:JSON.parse(value);
  };
}
function atr(bs:PriceBar[]):number {
  const xs=bs.slice(-15);if(xs.length<15)return NaN;
  return xs.slice(1).reduce((a,b,i)=>a+Math.max(b.high-b.low,Math.abs(b.high-xs[i].close),Math.abs(b.low-xs[i].close)),0)/14;
}
function splitAdjusted(bs:PriceBar[]):PriceBar[] {
  let divisor=1;
  const out:PriceBar[]=[];
  for(let i=bs.length-1;i>=0;i--){const b=bs[i];out.push({...b,open:b.open/divisor,high:b.high/divisor,low:b.low/divisor,close:b.close/divisor,volume:b.volume*divisor});divisor*=b.split;}
  return out.reverse();
}
function months(bs:PriceBar[]):PriceBar[] {
  return bs.filter((b,i)=>i===bs.length-1||b.date.slice(0,7)!==bs[i+1].date.slice(0,7));
}
export type Comparator='cash'|'vas'|'equal-weight'|'timesfm'|'asx-no-forecast'|'asx-veto';
export function makePolicy(candidate:Candidate|Comparator,config:CampaignConfig,data:Dataset,source?:string):Policy {
  const family=typeof candidate==='string'?candidate:candidate.family;
  const parameters=typeof candidate==='string'?{}:candidate.parameters??{};
  const strategySource=typeof candidate==='string'?source:candidate.source;
  const custom=strategySource?compile(strategySource,family.startsWith('etf-')?'targetWeights':'proposeTrade'):null;
  const monthEnd=new Set(data.sessions.filter((d,i)=>i<data.sessions.length-1&&d.slice(0,7)!==data.sessions[i+1].slice(0,7)));
  let first=true;
  return (obs:Observation)=>{
    if(family==='cash')return {};
    if(family==='vas'||family==='equal-weight'||family.startsWith('etf-')) {
      if(!first&&(family==='vas'||!monthEnd.has(obs.date)))return {};
      first=false;
      const universe=family==='vas'?['VAS.AX']:config.etfs;
      const weights:Record<string,number>=Object.fromEntries(universe.map(s=>[s,0]));
      for(const s of universe)if(!obs.history[s]?.length)throw new Error(`Missing ETF history: ${s}`);
      if(family==='vas')weights['VAS.AX']=1;
      else if(family==='equal-weight')for(const s of universe)weights[s]=1/universe.length;
      else if(custom){
        const proposed=custom({date:obs.date,history:Object.fromEntries(universe.map(s=>[s,obs.history[s]])),parameters,cashReturns:Object.fromEntries(Object.entries(data.cashReturns).filter(([d])=>d<=obs.date))});
        if(!proposed||Object.keys(proposed).some(s=>!universe.includes(s)))throw new Error('Invalid custom ETF weights');
        Object.assign(weights,proposed);
      } else if(family==='etf-trend') {
        const window=parameters.months??10;if(!Number.isInteger(window)||window<2)throw new Error('Invalid trend window');
        for(const s of universe){const m=months(obs.history[s]);if(m.length>=window&&m.at(-1)!.totalReturn>m.slice(-window).reduce((a,b)=>a+b.totalReturn,0)/window)weights[s]=1/universe.length;}
      } else {
        const window=parameters.months??12;if(!Number.isInteger(window)||window<2)throw new Error('Invalid momentum window');
        const ranked=universe.map(s=>{const m=months(obs.history[s]);const older=m.at(-window-1),last=m.at(-1)!;if(!older)return {s,edge:-Infinity};const cash=Object.entries(data.cashReturns).filter(([d])=>d>older.date&&d<=last.date).reduce((v,[,r])=>v*(1+r),1)-1;return {s,edge:last.totalReturn/older.totalReturn-1-cash};}).filter(v=>v.edge>0).sort((a,b)=>b.edge-a.edge||a.s.localeCompare(b.s)).slice(0,2);
        for(const {s} of ranked)weights[s]=.5;
      }
      return {weights};
    }
    const orders:Order[]=[];const adjustments:NonNullable<ReturnType<Policy>['adjustments']>={};
    for(const symbol of config.stocks){
      const history=obs.history[symbol];if(!history?.length||history.at(-1)!.date!==obs.date)continue;
      const b=history.at(-1)!;if(b.terminal)continue;const f=data.forecasts?.[symbol]?.[obs.date];
      if(family==='timesfm'){
        if(obs.held.includes(symbol)||!f||f.asOf!==obs.date||f.horizonDays!==10)continue;
        const distance=2*atr(splitAdjusted(history));if(!Number.isFinite(distance)||distance<=0)continue;
        const estimatedQty=Math.floor(Math.min(obs.equity*config.riskFraction/distance,(obs.equity*.5-config.brokerage)/b.close));
        if(estimatedQty<=0)continue;
        const drag=2*config.slippageBps/10000+2*config.brokerage/(estimatedQty*b.close);
        const edge=f.predictedReturnPct/100-drag;if(edge<=0)continue;
        orders.push({symbol,stop:b.close-distance,stopDistance:distance,target:null,holdSessions:10,rank:edge,forecastPrice:b.close*(1+f.predictedReturnPct/100),fixedExit:true});
        continue;
      }
      if(!custom)throw new Error('ASX policy requires archived source');
      const market=family==='asx-no-forecast'||(typeof candidate!=='string'&&candidate.forecastMode==='absent')?undefined:f?{timesfm:f}:undefined;
      const p=custom(splitAdjusted(history).map(({date,open,high,low,close,volume})=>({date,open,high,low,close,volume})),market);
      if(p===null)continue;
      if(p.side!=='long'&&p.side!=='short')throw new Error('Invalid proposal side');
      if(!p.entry||![p.entry.min,p.entry.max,p.stopLoss].every(Number.isFinite)||p.entry.min<=0||p.entry.max<p.entry.min||!Number.isInteger(p.maxHoldDays)||p.maxHoldDays<1||(p.target!==null&&!Number.isFinite(p.target)))throw new Error('Invalid strategy proposal');
      if(obs.held.includes(symbol)){adjustments[symbol]={stop:p.stopLoss,target:p.target,exit:p.side==='short'};continue;}
      if(p.side!=='long')continue;
      const risk=p.entry.max-p.stopLoss;if(!(risk>0))continue;
      orders.push({symbol,stop:p.stopLoss,target:p.target,holdSessions:p.maxHoldDays,entry:p.entry,rank:p.target===null?0:(p.target-p.entry.max)/risk});
    }
    return {orders,adjustments};
  };
}
