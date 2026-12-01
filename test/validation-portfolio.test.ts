// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate, type SimulationInput, type SimulationOptions, type PriceBar } from '../research/engine/validation-portfolio.js';

const bar=(date:string,price=10,extra:Partial<PriceBar>={}):PriceBar=>({date,open:price,high:price,low:price,close:price,volume:100000,totalReturn:price,split:1,distribution:0,...extra});
const options:SimulationOptions={start:'2025-01-01',end:'2025-01-31',initialCapital:1000,brokerage:0,slippageBps:0,riskFraction:.01,maxPositions:2,minTradedValue:0};
const input=(bars:PriceBar[]):SimulationInput=>({sessions:bars.map(b=>b.date),symbols:{A:bars},membership:{A:[{from:'2025-01-01',to:'9999-12-31'}]},cashReturns:Object.fromEntries(bars.map(b=>[b.date,0]))});
const near=(actual:number,expected:number)=>assert(Math.abs(actual-expected)<1e-8,`${actual} != ${expected}`);

test('next-session fills, explicit costs, liquidation and FIFO reconcile',()=>{
  const result=simulate(input([bar('2025-01-02'),bar('2025-01-03'),bar('2025-01-06')]),{...options,brokerage:3,slippageBps:100},o=>o.date==='2025-01-02'?{weights:{A:1}}:{});
  assert.equal(result.fills[0].date,'2025-01-03');assert.equal(result.fills[0].qty,98);
  near(result.finalCapital,974.4);near(result.costs,25.6);
  near(result.taxLots.reduce((v,l)=>v+l.proceeds-l.cost,0),-25.6);
  near(result.daily.at(-1)!.cash,result.finalCapital);
});
test('split doubles shares, distribution becomes receivable then cash on pay date',()=>{
  const result=simulate(input([bar('2025-01-02'),bar('2025-01-03'),bar('2025-01-06',4.5,{split:2,distribution:.5,distributionPayDate:'2025-01-08'}),bar('2025-01-07',4.5),bar('2025-01-08',4.5)]),options,o=>o.date==='2025-01-02'?{weights:{A:1}}:{});
  near(result.daily[2].receivables,100);near(result.daily[2].capital,1000);
  near(result.daily[3].cash,0);near(result.finalCapital,1000);near(result.distributions,100);
  assert.equal(result.fills[1].qty,200);near(result.taxLots[0].cost,1000);
});
test('gap stop exits at the opening price and ambiguous bar uses the stop',()=>{
  const order={symbol:'A',stop:9,target:12,holdSessions:10,rank:1};
  const run=(third:PriceBar)=>simulate(input([bar('2025-01-02'),bar('2025-01-03'),third]),options,o=>o.date==='2025-01-02'?{orders:[order]}:{});
  const gap=run(bar('2025-01-06',7,{high:12,low:6,close:10}));
  assert.equal(gap.fills[1].reason,'gap-stop');assert.equal(gap.fills[1].price,7);near(gap.finalCapital,970);
  const ambiguous=run(bar('2025-01-06',10,{high:13,low:8}));
  assert.equal(ambiguous.fills[1].reason,'stop');assert.equal(ambiguous.fills[1].price,9);near(ambiguous.finalCapital,990);
});
test('cash accrues only on cash and missing returns fail',()=>{
  const data=input([bar('2025-01-02'),bar('2025-01-03')]);data.cashReturns['2025-01-02']=.01;data.cashReturns['2025-01-03']=.02;
  const result=simulate(data,options,()=>({}));near(result.finalCapital,1030.2);near(result.cashInterest,30.2);
  delete data.cashReturns['2025-01-03'];assert.throws(()=>simulate(data,options,()=>({})),/Missing cash return/);
});
test('terminal zero settlement cannot be repurchased by pending allocation',()=>{
  const data=input([bar('2025-01-02'),bar('2025-01-03'),bar('2025-01-06',0,{terminal:true})]);
  const result=simulate(data,options,()=>({weights:{A:1}}));
  assert(Number.isFinite(result.finalCapital));near(result.finalCapital,0);
  assert.equal(result.fills.filter(f=>f.side==='buy').length,1);
});
test('last session fees contribute to drawdown',()=>{
  const result=simulate(input([bar('2025-01-02'),bar('2025-01-03')]),{...options,brokerage:3},()=>({weights:{A:1}}));
  near(result.finalCapital,994);near(result.maxDrawdown,.006);
});
