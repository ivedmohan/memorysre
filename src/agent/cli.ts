// npm run investigate -- --ticket INC-1 --q "checkout is failing with 502s" [--mode none|stuff|tiered] [--service checkout] [--resolve]
import { investigate, resolve } from "./investigate.js";
import { Meko } from "../meko/client.js";
import { TieredMemory } from "../memory/tiered.js";
import { config } from "../config.js";
import { closeDb } from "../tools/index.js";

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1]?.startsWith("--") || arr[i + 1] === undefined ? "true" : arr[i + 1]] : [])).filter((x) => x.length));
const mode = (args.mode ?? "tiered") as "none" | "stuff" | "tiered";
const meko = mode === "tiered" && config.meko.apiKey ? await new Meko({ agentId: config.engineer }).connect() : undefined;
if (mode === "tiered" && !meko) console.error("warning: MEKO_API_KEY not set, running tiered mode with T0/T3 only");
const memory = new TieredMemory(meko, config.engineer);
const trace = await investigate({ ticketId: args.ticket ?? "INC-adhoc", question: args.q ?? "checkout is failing", service: args.service, memoryMode: mode, meko, memory });
console.log(JSON.stringify({ id: trace.id, ms: trace.ms, turns: trace.turns, tokens: trace.tokens, toolCalls: trace.toolCalls.map((t) => t.name), recall: trace.recall && { outcome: trace.recall.outcome, tier: trace.recall.tier, steps: trace.recall.steps.map((s) => `${s.tier}:${s.outcome}@${s.bestScore}`) }, diagnosis: trace.diagnosis, error: trace.error }, null, 2));
if (args.resolve === "true" && trace.diagnosis) {
  const r = await resolve({ trace, memory, meko, confirmedBy: config.engineer });
  console.log("learned:", JSON.stringify({ memoryId: r.memoryId, proposal: r.proposal }));
}
await meko?.close();
await closeDb();
