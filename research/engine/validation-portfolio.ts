// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
/** Deterministic raw-price, cash-accounted execution shared by trading domains. */
export const VALIDATION_ENGINE_VERSION = 'cash-portfolio.v1';
export interface PriceBar {
  date: string; open: number; high: number; low: number; close: number; volume: number;
  totalReturn: number; split: number; distribution: number; distributionPayDate?: string; terminal?: boolean;
}
export interface Order {
  symbol: string; stop: number; target: number | null; holdSessions: number; rank: number;
  entry?: { min: number; max: number };
  /** A fixed forecast price cap, evaluated again at the actual opening fill. */
  forecastPrice?: number; stopDistance?: number; fixedExit?: boolean;
}
export interface Decision { orders?: Order[]; weights?: Record<string, number>; adjustments?: Record<string, { stop: number; target: number | null; exit?: boolean }> }
export interface Observation {
  date: string; history: Record<string, PriceBar[]>; held: string[]; equity: number;
}
export type Policy = (observation: Observation) => Decision;
export interface SimulationInput {
  sessions: string[]; symbols: Record<string, PriceBar[]>;
  membership: Record<string, Array<{from:string;to:string}>>; cashReturns: Record<string, number>;
}
export interface SimulationOptions {
  start: string; end: string; initialCapital: number; brokerage: number; slippageBps: number;
  riskFraction: number; maxPositions: number; minTradedValue: number;
  riskScale?: Record<string,number>; liquidate?: boolean;
}
export interface Fill { date:string; symbol:string; side:'buy'|'sell'; qty:number; price:number; brokerage:number; slippage:number; reason:string }
export interface EquityPoint { date:string; capital:number; cash:number; receivables:number; exposure:number; value:number }
export interface SimulationResult { schema:string; initialCapital:number; finalCapital:number; maxDrawdown:number; daily:EquityPoint[]; fills:Fill[]; turnover:number; costs:number; cashInterest:number; distributions:number; taxLots: Array<{symbol:string; acquired:string; disposed:string; qty:number; cost:number; proceeds:number}> }
interface Position { qty:number; stop:number; target:number|null; expiry:number; fixed:boolean; acquired:string; basis:number; lots:Array<{acquired:string;qty:number;basis:number}> }

export function simulate(input:SimulationInput, o:SimulationOptions, policy:Policy):SimulationResult {
  const dates=input.sessions.filter(d=>d>=o.start&&d<=o.end);
  if(!dates.length) throw new Error('No simulation sessions');
  if(!(o.initialCapital>0)||!(o.riskFraction>0&&o.riskFraction<=1)) throw new Error('Invalid capital/risk');
  const bars=Object.fromEntries(Object.entries(input.symbols).map(([s,bs])=>[s,new Map(bs.map(b=>[b.date,b]))]));
  const histories:Record<string,PriceBar[]>={};
  for(const [s,bs] of Object.entries(input.symbols)) histories[s]=bs.filter(b=>b.date<dates[0]);
  const positions:Record<string,Position>={};
  const receivables:Array<{payDate:string;amount:number}>=[];
  const fills:Fill[]=[]; const daily:EquityPoint[]=[];
  const taxLots:SimulationResult['taxLots']=[];
  let cash=o.initialCapital, previous=o.initialCapital, peak=previous, maxDrawdown=0;
  let turnover=0,costs=0,cashInterest=0,distributions=0, priorScale=1;
  let pending:Decision={};
  const slip=o.slippageBps/10000;
  const member=(s:string,d:string)=>input.membership[s]?.some(m=>m.from<=d&&d<=m.to)??false;
  const equity=(date:string,mark:'open'|'close')=>cash+receivables.reduce((a,r)=>a+r.amount,0)+Object.entries(positions).reduce((v,[s,p])=>{
    const b=bars[s]?.get(date); if(!b) throw new Error(`Missing held price: ${s} ${date}`); return v+p.qty*b[mark];
  },0);
  const sell=(symbol:string,qty:number,raw:number,date:string,reason:string)=>{
    const p=positions[symbol]; if(!p||qty<=0) return;
    qty=Math.min(qty,p.qty); const price=raw*(1-slip); const proceeds=qty*price-o.brokerage;
    let remaining=qty, basis=0;
    while(remaining>1e-9&&p.lots.length){
      const lot=p.lots[0],sold=Math.min(remaining,lot.qty),cost=lot.basis*sold/lot.qty;
      taxLots.push({symbol,acquired:lot.acquired,disposed:date,qty:sold,cost,proceeds:proceeds*sold/qty});
      lot.qty-=sold;lot.basis-=cost;basis+=cost;remaining-=sold;if(lot.qty<1e-9)p.lots.shift();
    }
    cash+=proceeds; costs+=raw*slip*qty+o.brokerage; turnover+=qty*raw;
    fills.push({date,symbol,side:'sell',qty,price,brokerage:o.brokerage,slippage:raw*slip*qty,reason});
    p.basis-=basis;p.qty-=qty;if(p.qty<1e-9)delete positions[symbol];
  };
  const buy=(symbol:string,qty:number,raw:number,date:string,position:Omit<Position,'qty'|'basis'|'lots'>)=>{
    const price=raw*(1+slip); qty=Math.min(Math.floor(qty),Math.floor((cash-o.brokerage)/price));
    if(qty<=0)return;
    const spend=qty*price+o.brokerage;cash-=spend;costs+=raw*slip*qty+o.brokerage;turnover+=qty*raw;
    fills.push({date,symbol,side:'buy',qty,price,brokerage:o.brokerage,slippage:raw*slip*qty,reason:'next-session'});
    if(positions[symbol]){positions[symbol].qty+=qty;positions[symbol].basis+=spend;positions[symbol].lots.push({acquired:date,qty,basis:spend});}else positions[symbol]={...position,qty,basis:spend,lots:[{acquired:date,qty,basis:spend}]};
  };
  for(let i=0;i<dates.length;i++) {
    const date=dates[i]; const scale=o.riskScale ? o.riskScale[date] : 1;
    if(!(scale>=0&&scale<=1))throw new Error('Exposure scale must be within [0,1]');
    const cashReturn=input.cashReturns[date];if(!Number.isFinite(cashReturn))throw new Error(`Missing cash return: ${date}`);
    const interest=cash*cashReturn;cash+=interest;cashInterest+=interest;
    for(const [s,p] of Object.entries(positions)) {
      const b=bars[s]?.get(date);if(!b)throw new Error(`Missing held price: ${s} ${date}`);
      p.qty*=b.split;for(const lot of p.lots)lot.qty*=b.split;p.stop/=b.split;if(p.target!==null)p.target/=b.split;
      if(b.distribution>0){const amount=p.qty*b.distribution;receivables.push({payDate:b.distributionPayDate??date,amount});distributions+=amount;}
    }
    for(let j=receivables.length-1;j>=0;j--)if(receivables[j].payDate<=date){cash+=receivables[j].amount;receivables.splice(j,1);}
    // Protective orders have priority over discretionary opening orders.
    for(const [s,p] of Object.entries(positions)) {
      const b=bars[s].get(date)!;
      if(b.open<=p.stop)sell(s,p.qty,b.open,date,'gap-stop');
      else if(!member(s,date))sell(s,p.qty,b.open,date,'membership-exit');
      else if(pending.adjustments?.[s]?.exit)sell(s,p.qty,b.open,date,'signal');
    }
    // Monthly risk changes resize existing positions and charge real transactions.
    if(scale!==priorScale && pending.weights===undefined){
      const ratio=priorScale>0?scale/priorScale:0;
      for(const s of Object.keys(positions).sort()){
        const p=positions[s],b=bars[s].get(date)!;const desired=Math.floor(p.qty*ratio);
        if(desired<p.qty)sell(s,p.qty-desired,b.open,date,'risk-scale');
        else if(desired>p.qty)buy(s,desired-p.qty,b.open,date,p);
      }
    }
    priorScale=scale;
    if(pending.weights) {
      const weights=pending.weights;
      if(Object.values(weights).some(w=>!Number.isFinite(w)||w<0)||Object.values(weights).reduce((a,b)=>a+b,0)>1+1e-9)throw new Error('Invalid target weights');
      const total=equity(date,'open');const desired:Record<string,number>={};
      for(const s of new Set([...Object.keys(positions),...Object.keys(weights)])){
        const b=bars[s]?.get(date);if(!b)throw new Error(`Missing rebalance price: ${s} ${date}`);
        const w=member(s,date)?(weights[s]??0)*scale:0;
        desired[s]=Math.floor(Math.max(0,total*w-o.brokerage)/(b.open*(1+slip)));
      }
      for(const s of Object.keys(desired).sort())if(positions[s]&&positions[s].qty>desired[s])sell(s,positions[s].qty-desired[s],bars[s].get(date)!.open,date,'rebalance');
      for(const s of Object.keys(desired).sort())if(desired[s]>(positions[s]?.qty??0))buy(s,desired[s]-(positions[s]?.qty??0),bars[s].get(date)!.open,date,{stop:0,target:null,expiry:Infinity,fixed:true,acquired:date});
    }
    for(const originalOrder of [...(pending.orders??[])].sort((a,b)=>Math.round(b.rank*1e10)-Math.round(a.rank*1e10)||a.symbol.localeCompare(b.symbol))) {
      const s=originalOrder.symbol,b=bars[s]?.get(date);if(!b||b.terminal||b.open<=0||positions[s]||!member(s,date)||Object.keys(positions).length>=o.maxPositions)continue;
      const order={...originalOrder,stop:originalOrder.stop/b.split,target:originalOrder.target===null?null:originalOrder.target/b.split,
        entry:originalOrder.entry?{min:originalOrder.entry.min/b.split,max:originalOrder.entry.max/b.split}:undefined,
        stopDistance:originalOrder.stopDistance===undefined?undefined:originalOrder.stopDistance/b.split,
        forecastPrice:originalOrder.forecastPrice===undefined?undefined:originalOrder.forecastPrice/b.split};
      const past=histories[s].slice(-10);const adv=past.reduce((a,v)=>a+v.close*v.volume,0)/past.length;
      if(!Number.isFinite(adv)||adv<o.minTradedValue)continue;
      // Explicit next-open policy: intraday range touching is not an opening fill.
      if(order.entry&&(b.open<order.entry.min||b.open>order.entry.max))continue;
      const fill=b.open*(1+slip),stop=order.stopDistance?fill-order.stopDistance:order.stop;
      if(!Number.isFinite(stop)||!(stop>0&&stop<fill)||!Number.isInteger(order.holdSessions)||order.holdSessions<1)continue;
      const capital=equity(date,'open');const budget=Math.min(cash,capital*.5*scale);
      const qty=Math.floor(Math.min(capital*o.riskFraction*scale/(fill-stop),Math.max(0,budget-o.brokerage)/fill));
      if(qty<=0)continue;
      if(order.forecastPrice!==undefined&&order.forecastPrice*(1-slip)*qty-fill*qty-2*o.brokerage<=0)continue;
      buy(s,qty,b.open,date,{stop,target:order.target,expiry:i+order.holdSessions-1,fixed:order.fixedExit??false,acquired:date});
    }
    for(const [s,p] of Object.entries(positions)) {
      const b=bars[s].get(date)!;
      if(b.low<=p.stop)sell(s,p.qty,Math.min(p.stop,b.open),date,'stop');
      else if(p.target!==null&&b.high>=p.target)sell(s,p.qty,p.target,date,'target');
      else if(i>=p.expiry)sell(s,p.qty,b.close,date,'expiry');
      else if(b.terminal)sell(s,p.qty,b.close,date,'terminal-settlement');
    }
    for(const [s,bs] of Object.entries(bars)){const b=bs.get(date);if(b)histories[s].push(b);}
    if(i===dates.length-1&&o.liquidate!==false)for(const [s,p] of Object.entries(positions))sell(s,p.qty,bars[s].get(date)!.close,date,'final-liquidation');
    const capital=equity(date,'close');peak=Math.max(peak,capital);maxDrawdown=Math.max(maxDrawdown,(peak-capital)/peak);
    daily.push({date,capital,cash,receivables:receivables.reduce((a,r)=>a+r.amount,0),exposure:Object.entries(positions).reduce((v,[s,p])=>v+p.qty*bars[s].get(date)!.close,0),value:capital/previous-1});previous=capital;
    pending=policy({date,history:histories,held:Object.keys(positions),equity:capital});
    for(const [s,a] of Object.entries(pending.adjustments??{})){const p=positions[s];if(p&&!p.fixed){p.stop=Math.max(p.stop,a.stop);p.target=a.target;}}
  }
  return {schema:VALIDATION_ENGINE_VERSION,initialCapital:o.initialCapital,finalCapital:previous,maxDrawdown,daily,fills,turnover:turnover/o.initialCapital,costs,cashInterest,distributions,taxLots};
}
