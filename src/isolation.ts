// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
/** Run an external worker with only explicit inputs, no host home or network. */
import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
export async function isolatedWorker(workdir:string, command:string[], timeoutMs=600000):Promise<{stdout:string;stderr:string}> {
  if(!command.length)throw new Error('Worker command is empty');
  const directory=await realpath(workdir);
  const args=['--die-with-parent','--unshare-all','--new-session','--clearenv','--setenv','PATH','/usr/bin:/bin','--setenv','HOME','/work','--ro-bind','/usr','/usr','--ro-bind','/bin','/bin','--ro-bind','/lib','/lib','--ro-bind-try','/lib64','/lib64','--proc','/proc','--dev','/dev','--tmpfs','/tmp','--bind',directory,'/work','--chdir','/work','--',...command];
  return new Promise((resolve,reject)=>{
    const child=spawn('bwrap',args,{stdio:['ignore','pipe','pipe']});let stdout='',stderr='',done=false;
    const finish=(error?:Error)=>{if(done)return;done=true;clearTimeout(timer);if(error)reject(error);else resolve({stdout,stderr});};
    const timer=setTimeout(()=>{child.kill('SIGKILL');finish(new Error('Isolated worker timed out'));},timeoutMs);
    child.stdout.on('data',b=>{stdout+=b;if(stdout.length>4_000_000){child.kill('SIGKILL');finish(new Error('Worker output limit exceeded'));}});
    child.stderr.on('data',b=>{stderr+=b;if(stderr.length>4_000_000){child.kill('SIGKILL');finish(new Error('Worker output limit exceeded'));}});
    child.on('error',finish);child.on('exit',code=>finish(code===0?undefined:new Error(`Isolated worker exited ${code}: ${stderr.slice(-4000)}`)));
  });
}
