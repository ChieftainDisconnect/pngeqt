// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Dataset } from './types.js';

/** Tool-free inference: the model receives a bounded prompt and can only return
 * candidate text. It has no file, shell, browsing, extension or session tools. */
export async function proposeWithPi(work:string,model:string,timeoutMs:number):Promise<void> {
  if(!model.trim())throw new Error('Pin agent.model in campaign config before AutoResearch');
  const request=JSON.parse(await readFile(path.join(work,'request.json'),'utf8'));
  const training=request.training as Dataset;
  // Fixed sampling policy is part of the frozen software. The full training
  // snapshot is retained for isolated offline adapters, but not put in a prompt.
  request.training={source:training.source,through:training.sessions.at(-1),
    recent:Object.fromEntries(Object.entries(training.symbols).slice(0,3).map(([s,bs])=>[s,bs.slice(-90)])),
    monthly:Object.fromEntries(Object.entries(training.symbols).map(([s,bs])=>[s,bs.filter((b,i)=>i===bs.length-1||b.date.slice(0,7)!==bs[i+1].date.slice(0,7)).slice(-60)])),
    forecasts:Object.fromEntries(Object.entries(training.forecasts??{}).slice(0,3).map(([s,fs])=>[s,Object.fromEntries(Object.entries(fs).slice(-18))]))};
  const prompt=path.join(work,'prompt.txt');
  await writeFile(prompt,`Return only one JSON object conforming to candidate, with reason and source or parameters. No markdown. Do not use specific symbols or dates as signal rules. One structural hypothesis per proposal. No selection of outcomes outside this supplied history.\n${JSON.stringify(request)}`);
  const args=['--print','--no-tools','--no-context-files','--no-extensions','--no-skills','--no-prompt-templates','--no-themes','--no-session','--no-approve','--model',model,'--system-prompt','You propose one deterministic trading research candidate from the supplied development evidence. You have no tools. Output JSON only.',`@${prompt}`];
  const output=await new Promise<string>((resolve,reject)=>{
    const child=spawn('pi',args,{cwd:work,stdio:['ignore','pipe','pipe'],env:{...process.env,PI_TELEMETRY:'0'}});
    let stdout='',stderr='',done=false;
    const finish=(error?:Error)=>{if(done)return;done=true;clearTimeout(timer);if(error)reject(error);else resolve(stdout);};
    const timer=setTimeout(()=>{child.kill('SIGKILL');finish(new Error('Candidate generation timed out'));},timeoutMs);
    child.stdout.on('data',chunk=>{stdout+=chunk;if(stdout.length>2_000_000){child.kill('SIGKILL');finish(new Error('Candidate output exceeds limit'));}});
    child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4000);});
    child.on('error',finish);child.on('exit',code=>finish(code===0?undefined:new Error(`Candidate provider failed (${code}): ${stderr}`)));
  });
  const candidate=JSON.parse(output.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,''));
  await writeFile(path.join(work,'candidate.json'),JSON.stringify(candidate));
}
