// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { rm } from "node:fs/promises";
// Evidence, agent logs, accepted candidates and rollback snapshots are retained.
// Only this explicitly disposable cache namespace may be removed.
await rm(".autoresearch/cache", { recursive: true, force: true });
console.log("Removed disposable cache; research evidence retained.");
