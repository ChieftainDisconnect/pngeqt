import type { ReturnPoint } from './types.js';
export const mean=(x:number[])=>x.reduce((a,b)=>a+b,0)/x.length;
export function variance(x:number[]):number { const m=mean(x);return x.length>1?x.reduce((a,v)=>a+(v-m)**2,0)/(x.length-1):0; }
export function annualized(x:number[]):number {if(!x.length||x.some(v=>!Number.isFinite(v)||v<=-1))throw new Error('Invalid daily returns');return Math.expm1(x.reduce((a,v)=>a+Math.log1p(v),0)*252/x.length);}
export function align(a:ReturnPoint[],b:ReturnPoint[]):[number[],number[]] {
  if(a.length!==b.length||!a.length||a.some((p,i)=>p.date!==b[i].date))throw new Error('Comparisons require identical dates');
  return [a.map(p=>p.value),b.map(p=>p.value)];
}
export function random(seed=42):()=>number {return ()=>{seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};}
export function pairedBootstrap(a:ReturnPoint[],b:ReturnPoint[],samples=10000,block=20,alpha=.05) {
  const [x,y]=align(a,b);if(x.length<Math.max(252,block*10))return null;
  const rand=random(),differences:number[]=[];
  for(let k=0;k<samples;k++){
    const xs:number[]=[],ys:number[]=[];
    while(xs.length<x.length){const start=Math.floor(rand()*(x.length-block+1));for(let j=0;j<block&&xs.length<x.length;j++){xs.push(x[start+j]);ys.push(y[start+j]);}}
    differences.push(annualized(xs)-annualized(ys));
  }
  differences.sort((a,b)=>a-b);
  return {advantage:annualized(x)-annualized(y),lower:differences[Math.floor(alpha*samples)],upper:differences[Math.min(samples-1,Math.ceil((1-alpha)*samples)-1)],alpha,block,samples};
}
function normalCdf(x:number):number {const t=1/(1+.2316419*Math.abs(x));const d=.3989422804014327*Math.exp(-x*x/2);const p=1-d*t*(.319381530+t*(-.356563782+t*(1.781477937+t*(-1.821255978+t*1.330274429))));return x>=0?p:1-p;}
function quantile(p:number):number {let lo=-10,hi=10;for(let i=0;i<80;i++){const mid=(lo+hi)/2;if(normalCdf(mid)<p)lo=mid;else hi=mid;}return (lo+hi)/2;}
/** Daily Sharpe units throughout, with skew/kurtosis adjustment. */
export function deflatedSharpe(returns:number[], trialSharpes:number[], trials:number) {
  if(returns.length<252||trialSharpes.length<2||trials<2)return null;
  const n=returns.length,m=mean(returns),sd=Math.sqrt(variance(returns));if(!sd)return null;
  const sr=m/sd;const skew=mean(returns.map(v=>((v-m)/sd)**3));const kurt=mean(returns.map(v=>((v-m)/sd)**4));
  const srSpread=Math.sqrt(variance(trialSharpes));
  if(!srSpread)return null;
  const threshold=srSpread*((1-.5772156649)*quantile(1-1/trials)+.5772156649*quantile(1-1/(trials*Math.E)));
  const denom=1-skew*sr+(kurt-1)*sr*sr/4;
  if(!(denom>0))return null;
  return {probability:normalCdf((sr-threshold)*Math.sqrt(n-1)/Math.sqrt(denom)),dailySharpe:sr,selectionThreshold:threshold,effectiveTrials:trials,limitations:['Asymptotic diagnostic; serial dependence may make it optimistic. Use the paired block interval for qualification.']};
}
export function riskScales(points:ReturnPoint[],lookback=252,target=.10):Record<string,number> {
  const scales:Record<string,number>={};let scale=1;
  for(let i=0;i<points.length;i++) {
    if(i===0||points[i].date.slice(0,7)!==points[i-1].date.slice(0,7)) {
      // Insufficient trailing evidence is cash, never leverage or a future estimate.
      scale=i<lookback?0:Math.min(1,target/(Math.sqrt(variance(points.slice(i-lookback,i).map(p=>p.value)))*Math.sqrt(252)||target));
    }
    scales[points[i].date]=scale;
  }
  return scales;
}
