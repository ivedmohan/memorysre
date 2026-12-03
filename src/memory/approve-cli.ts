// npx tsx src/memory/approve-cli.ts <memoryId> [memoryId...]
// The human review gate: promotes private (T1) fixes into the team's shared knowledge base (T2).
import { TieredMemory } from "./tiered.js";
import { Meko } from "../meko/client.js";
import { config } from "../config.js";
const ids = process.argv.slice(2);
if (ids.length === 0) { console.error("usage: npm run approve -- <memoryId> [memoryId...]"); process.exit(1); }
const m = await new Meko({ agentId: config.engineer }).connect();
console.log(JSON.stringify(await new TieredMemory(m, config.engineer).approve(ids)));
await m.close();
