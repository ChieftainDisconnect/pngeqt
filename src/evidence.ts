// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
/** Domain-neutral, content-addressed evidence. Never overwrites an identity. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';

export function digest(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([,v]) => v !== undefined).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite evidence value');
  return JSON.stringify(value) ?? 'null';
}
export async function putObject(root: string, bytes: string | Uint8Array): Promise<string> {
  const hash = digest(bytes);
  await mkdir(path.join(root, 'objects'), { recursive: true });
  const file = path.join(root, 'objects', hash);
  try { await writeFile(file, bytes, { flag: 'wx', mode: 0o444 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    await getObject(root, hash);
  }
  return hash;
}
export async function getObject(root: string, hash: string): Promise<Buffer> {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid object identity');
  const bytes = await readFile(path.join(root, 'objects', hash));
  if (digest(bytes) !== hash) throw new Error(`Evidence integrity failure: ${hash}`);
  return bytes;
}
export async function putManifest(root: string, value: unknown): Promise<string> {
  return putObject(root, canonical(value));
}
export async function getManifest<T>(root: string, hash: string): Promise<T> {
  return JSON.parse((await getObject(root, hash)).toString()) as T;
}
/** One exclusive file per event, so concurrent writers cannot lose a trial. */
export async function recordEvent(root: string, event: Record<string, unknown>): Promise<string> {
  await mkdir(path.join(root, 'events'), { recursive: true });
  const id = `${new Date().toISOString().replaceAll(':','-')}-${randomUUID()}`;
  const hash = await putManifest(root, { ...event, recordedAt: new Date().toISOString(), id });
  await writeFile(path.join(root, 'events', `${id}.json`), canonical({ hash }), { flag: 'wx', mode: 0o444 });
  return hash;
}
export async function readEvents<T>(root: string): Promise<T[]> {
  const files = await readdir(path.join(root, 'events')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return Promise.all(files.sort().map(async file => {
    const ref = JSON.parse(await readFile(path.join(root, 'events', file), 'utf8'));
    return getManifest<T>(root, ref.hash);
  }));
}
