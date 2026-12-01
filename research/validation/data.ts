// free signals: https://194-242-56-10.sslip.io/m/gh
import type { Dataset, CampaignConfig, Bar } from './types.js';

export const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(new Date(s).getTime()) && new Date(s).toISOString().slice(0,10) === s;
export function invalidBar(b: Bar): boolean {
  return !isDay(b.date) || ![b.open,b.high,b.low,b.close,b.totalReturn].every(x => Number.isFinite(x) && (b.terminal ? x >= 0 : x > 0)) ||
    !Number.isFinite(b.split) || b.split <= 0 || !Number.isFinite(b.distribution) || b.distribution < 0 ||
    !Number.isFinite(b.volume) || b.volume < 0 || b.low > Math.min(b.open,b.close) || b.high < Math.max(b.open,b.close) || b.high < b.low;
}
export function validateData(data: Dataset, config: CampaignConfig): string[] {
  if (data.schema !== 'validation-data.v1' || !data.source || !data.retrievedAt) throw new Error('Dataset provenance required');
  if (!data.sessions.length || data.sessions.some((s,i) => !isDay(s) || (i > 0 && s <= data.sessions[i-1]))) throw new Error('Sessions must be sorted unique ISO dates');
  const limitations: string[] = [...(data.preparationIssues ?? [])];
  if(!config.agent || (config.agent.kind==='pi'&&!config.agent.model.trim()))limitations.push('AutoResearch model must be pinned before the campaign begins.');
  if (!data.actionsComplete) limitations.push('Corporate actions have not been certified complete.');
  if (!data.membershipComplete) limitations.push('Historical membership and delistings have not been certified complete.');
  if(Object.keys(data.symbols).some(s=>!/^[A-Z0-9^][A-Z0-9.^_-]*$/.test(s)))throw new Error('Invalid dataset symbol');
  const required = [...new Set([...config.stocks,...config.etfs,'VAS.AX'])];
  const covered = (kind: 'actions'|'membership'|'sessions'|'cash', symbols: string[]) =>
    data.evidence?.some(e => e.kind===kind && e.complete===true && e.source.trim() && Number.isFinite(Date.parse(e.retrievedAt)) && /^[a-f0-9]{64}$/.test(e.sha256) &&
      isDay(e.from??'') && isDay(e.to??'') && e.from!<=data.sessions[0] && e.to!>=data.sessions.at(-1)! && symbols.every(s=>e.symbols?.includes(s)));
  if(data.actionsComplete&&!covered('actions',required))limitations.push('Corporate-action completeness needs source evidence covering all symbols and sessions.');
  if(data.membershipComplete&&!covered('membership',required))limitations.push('Membership completeness needs source evidence covering all symbols and sessions.');
  if(!covered('sessions',[]))limitations.push('An independently sourced exchange-session calendar is required.');
  if(!covered('cash',[]))limitations.push('Cash returns need documented account/rate evidence covering all sessions.');
  const sessionSet = new Set(data.sessions);
  for (const symbol of required) {
    const bars = data.symbols[symbol];
    if (!bars?.length) { limitations.push(`Missing data: ${symbol}`); continue; }
    const members = data.membership[symbol];
    if (!members?.length) limitations.push(`Missing membership: ${symbol}`);
    for (let i=0;i<bars.length;i++) {
      const b=bars[i];
      if (invalidBar(b) || (i>0 && b.date<=bars[i-1].date)) limitations.push(`Invalid raw/action/return data: ${symbol} ${b.date}`);
    }
    if (bars.some(b=>b.distribution>0&&(!b.distributionPayDate||!isDay(b.distributionPayDate)||b.distributionPayDate<b.date))) limitations.push(`${symbol}: distribution payment dates missing or invalid.`);
    if (members?.some((m,i)=>i>0&&m.from<=members[i-1].to)) limitations.push(`${symbol}: overlapping or unsorted membership intervals.`);
    if (bars.some(b=>!sessionSet.has(b.date))) limitations.push(`${symbol}: price dates outside the exchange calendar.`);
    if (bars.some((b,i)=>b.terminal && i<bars.length-1)) limitations.push(`${symbol}: prices continue after terminal settlement.`);
    if (members?.some(m=>!isDay(m.from)||!isDay(m.to)||m.to<m.from)) throw new Error(`Invalid membership: ${symbol}`);
    if(data.actionsComplete&&bars.some((b,i)=>i>0&&bars[i-1].close>0&&bars[i-1].totalReturn>0&&Math.abs(b.totalReturn/bars[i-1].totalReturn-((b.close+b.distribution)*b.split/bars[i-1].close))>.005)) limitations.push(`${symbol}: total-return index does not reconcile to declared prices/actions.`);
    const available = new Set(bars.map(b=>b.date));
    const missing = data.sessions.filter(date=>members?.some(m=>date>=m.from&&date<=m.to) && !available.has(date));
    if (missing.length) limitations.push(`${symbol}: ${missing.length} missing member sessions (${missing[0]} first).`);
  }
  if (data.sessions.some(s=>!Number.isFinite(data.cashReturns[s])||data.cashReturns[s]<=-1)) limitations.push('Daily cash returns are incomplete.');
  if (data.forecasts && (!/^[a-f0-9]{40}$/.test(data.model?.revision??'') || data.model?.context!==256 || data.model?.stride!==5 || !data.model?.inference)) limitations.push('Forecast model revision/context/stride are not pinned to the comparator protocol.');
  for (const [symbol, rows] of Object.entries(data.forecasts ?? {})) for (const [date,f] of Object.entries(rows)) {
    if(f.asOf!==date || f.horizonDays!==10 || !Number.isFinite(f.predictedReturnPct) || !data.symbols[symbol]?.some(b=>b.date===date)) throw new Error(`Invalid exact-date forecast ${symbol} ${date}`);
  }
  for(const year of config.assessmentYears) {
    const start=`${year-2}-01-01`,end=`${year}-12-31`;
    for(let y=year-2;y<=year;y++)if(data.sessions.filter(d=>d.startsWith(String(y))).length<220)limitations.push(`Insufficient exchange sessions for ${y}.`);
    if(data.sessions[0]>=start||data.sessions.at(-1)!<`${year}-12-20`) limitations.push(`Incomplete training/assessment coverage for ${year}.`);
    for(const symbol of new Set([...config.etfs,'VAS.AX'])) {
      const available=new Set(data.symbols[symbol]?.map(b=>b.date)??[]);
      if(data.sessions.some(d=>d>=start&&d<=end&&!available.has(d))) limitations.push(`${symbol}: incomplete common comparison dates for ${year}.`);
    }
  }
  return [...new Set(limitations)];
}
export function validateConfig(c: CampaignConfig): void {
  if(c.schema!=='research-validation.v1'||!c.name||!c.etfs.length||new Set(c.etfs).size!==c.etfs.length||!c.stocks.length) throw new Error('Campaign needs a name, unique ETFs and ASX stocks');
  if(!c.assessmentYears.length || c.assessmentYears.some((y,i)=>!Number.isInteger(y)||y<1903||(i>0&&y<=c.assessmentYears[i-1]))) throw new Error('Explicit ascending assessment years required');
  for(const k of ['initialCapital','riskFraction','maxPositions','maxDrawdown','targetVolatility','volatilityLookback','independentSearches','variantsPerSearch','bootstrapSamples','blockLength','minimumAdvantage','maximumFinalists'] as const) if(!Number.isFinite(c[k])||c[k]<=0) throw new Error(`Invalid ${k}`);
  if(!['equal-weight','vas'].includes(c.benchmark)||![c.brokerage,c.slippageBps,c.minTradedValue].every(Number.isFinite))throw new Error('Invalid benchmark or costs');
  if(c.riskFraction>1||c.maxDrawdown>1||c.maxPositions%1||c.independentSearches%1||c.variantsPerSearch%1||c.bootstrapSamples<1000||c.brokerage<0||c.slippageBps<0||c.slippageBps>=10000||c.minTradedValue<0) throw new Error('Invalid risk, costs or budget');
  if([...c.stocks,...c.etfs].some(s=>!/^[A-Z0-9^][A-Z0-9.^_-]*$/.test(s))||new Set(c.stocks).size!==c.stocks.length)throw new Error('Invalid or duplicate stock symbols');
  if(c.agent&&(!Number.isFinite(c.agent.timeoutMs)||c.agent.timeoutMs<=0))throw new Error('Invalid agent timeout');
  if(!c.reviewMonths.length || c.reviewMonths.some((v,i)=>!Number.isInteger(v)||v<=0||(i>0&&v<=c.reviewMonths[i-1]))) throw new Error('Invalid forward reviews');
}
/** Copies historical inputs only. An open membership uses a sentinel, never its future exit date. */
export function through(data: Dataset, end: string): Dataset {
  return {...data, sessions:data.sessions.filter(d=>d<=end),
    symbols:Object.fromEntries(Object.entries(data.symbols).map(([s,bs])=>[s,bs.filter(b=>b.date<=end)])),
    cashReturns:Object.fromEntries(Object.entries(data.cashReturns).filter(([d])=>d<=end)),
    membership:Object.fromEntries(Object.entries(data.membership).map(([s,ms])=>[s,ms.filter(m=>m.from<=end).map(m=>({...m,to:m.to>end?'9999-12-31':m.to}))])),
    forecasts:data.forecasts?Object.fromEntries(Object.entries(data.forecasts).map(([s,fs])=>[s,Object.fromEntries(Object.entries(fs).filter(([d])=>d<=end))])):undefined};
}
