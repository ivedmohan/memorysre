// npx tsx src/memory/recall-cli.ts "<question>" [service] [engineer]
import { TieredMemory } from "./tiered.js";
import { Meko } from "../meko/client.js";
import { closeDb } from "../tools/index.js";
const [q = "checkout is failing with 502s", service, engineer = "engineer-b"] = process.argv.slice(2);
const m = await new Meko({ agentId: engineer }).connect();
const r = await new TieredMemory(m, engineer).recall(q, { service });
console.log(JSON.stringify({ outcome: r.outcome, tier: r.tier, steps: r.steps.map((s) => `${s.tier}:${s.outcome}@${s.bestScore}`), evidence: r.evidence.map((e) => `${e.tier} ${e.score.toFixed(2)} ${e.text.slice(0, 70)}`), gap: r.gap, tokensApprox: r.tokensApprox }, null, 1));
await m.close(); await closeDb();
