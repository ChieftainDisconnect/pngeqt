// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { digest, getManifest, getObject, putManifest, putObject } from '../../src/evidence.js';
interface Bundle { strategy: string; notes: string; provenance: unknown }
const store = (cwd:string) => path.join(cwd,'.validation');
export async function archiveCandidate(cwd:string, provenance:unknown):Promise<string> {
  const strategy=await putObject(store(cwd),await readFile(path.join(cwd,'research/trade-long/strategy.ts')));
  const notes=await putObject(store(cwd),await readFile(path.join(cwd,'research/trade-long/strategy.md')));
  return putManifest(store(cwd),{strategy,notes,provenance});
}
export async function verifiedCandidate(cwd:string, artifactFile:string):Promise<{strategy:Buffer;notes:Buffer}> {
  const artifact=JSON.parse(await readFile(path.resolve(cwd,artifactFile),'utf8'));
  const expected=artifact.provenance?.strategySha256;
  if(!expected)throw new Error('Candidate lacks a scored strategy hash; restoration denied');
  if(artifact.candidateArchive) {
    const bundle=await getManifest<Bundle>(store(cwd),artifact.candidateArchive);
    const strategy=await getObject(store(cwd),bundle.strategy),notes=await getObject(store(cwd),bundle.notes);
    if(digest(strategy)!==expected)throw new Error('Scored strategy/archive mismatch');
    return {strategy,notes};
  }
  // Legacy recovery uses bytes matching the recorded hash, never the current Git HEAD.
  const dirs=[path.join(cwd,'research/trade-long'),path.join(cwd,'.autoresearch/champion')];
  for(const base of ['research/trade-long/hypotheses','.autoresearch/accepted']) {
    const entries=await readdir(path.join(cwd,base),{withFileTypes:true}).catch(()=>[]);
    for(const e of entries)if(e.isDirectory())dirs.push(path.join(cwd,base,e.name,base.endsWith('accepted')?'research/trade-long':''));
  }
  for(const dir of dirs) {
    const strategy=await readFile(path.join(dir,'strategy.ts')).catch(()=>null);
    if(strategy&&digest(strategy)===expected) {
      const notes=await readFile(path.join(dir,'strategy.md'));
      return {strategy,notes};
    }
  }
  throw new Error(`No archived strategy matches scored hash ${expected}`);
}
export async function restoreVerifiedCandidate(cwd:string,artifactFile:string):Promise<void> {
  const bundle=await verifiedCandidate(cwd,artifactFile);
  await mkdir(path.join(cwd,'research/trade-long'),{recursive:true});
  await writeFile(path.join(cwd,'research/trade-long/strategy.ts'),bundle.strategy);
  await writeFile(path.join(cwd,'research/trade-long/strategy.md'),bundle.notes);
}
