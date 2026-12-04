// Baseline vs Meko on the same tickets. Conditions:
//   A none   : stateless agent
//   B stuff  : all previous fixes pasted into the prompt
//   C tiered : MemorySRE recall on Meko
// For each condition the ticket list is replayed in order; a ticket whose class was seen before is a "repeat".
// Each run: inject fault -> warm traffic -> investigate -> clear fault -> (auto-confirm if correct) -> learn.
// Tickets are ordered so the first one of each fault class comes first, then the repeats: --tickets 10 gives 5 first-time + 5 repeats.
// Each eval creates a fresh Meko datapack (promoted learnings cannot be deleted over MCP, so reuse would leak between evals); --datapack default reuses .env.
// Usage: npm run eval -- --conditions none,stuff,tiered --tickets 10 --runs 1 [--datapack fresh|default]
import fs from "node:fs";
import path from "node:path";
import { generateTickets } from "../tickets/generate.js";
import { investigate, resolve, type MemoryMode, type Trace } from "../agent/investigate.js";
import { Meko } from "../meko/client.js";
import { TieredMemory } from "../memory/tiered.js";
import { config } from "../config.js";
import { recordTicket, closeDb } from "../tools/index.js";

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1]?.startsWith("--") || arr[i + 1] === undefined ? "true" : arr[i + 1]] : [])).filter((x) => x.length));
const conditions = (args.conditions ?? "none,stuff,tiered").split(",") as MemoryMode[];
const nTickets = Number(args.tickets ?? 10);
const runs = Number(args.runs ?? 1);
const datapackMode = args.datapack ?? "fresh";

/** First occurrence of every fault class (in ticket order), then the rest in order, cut to n. */
function pickTickets(n: number) {
  const all = generateTickets(36);
  const firsts: typeof all = [], rest: typeof all = [];
  const seen = new Set<string>();
  for (const t of all) (seen.has(t.fault_class) ? rest : (seen.add(t.fault_class), firsts)).push(t);
  return [...firsts, ...rest].slice(0, n);
}
const ports: Record<string, number> = { gateway: 8081, checkout: 8082, payments: 8083 };

async function fault(service: string, name: string, on: boolean) {
  await fetch(`http://localhost:${ports[service]}/admin/fault`, { method: "POST", body: JSON.stringify({ name, on }) });
}
async function warm(n = 12) {
  for (let i = 0; i < n; i++) await fetch(`${config.gatewayUrl}/checkout?sku=${i % 2 ? "sku-2" : "sku-1"}`).catch(() => {});
}

interface Row { condition: MemoryMode; run: number; ticket: string; fault_class: string; repeat: boolean; variant: boolean; correct: boolean; reused: boolean; recall?: string; ms: number; tokens: number; toolCalls: number; turns: number; error?: string }
const rows: Row[] = [];
const outDir = path.resolve("eval/results");
const file = path.join(outDir, `eval-${Date.now()}.json`);
const traceDir = path.join(path.resolve("eval/traces"), path.basename(file, ".json")); // one folder of traces per results file
/** Written after every ticket so a crash mid-eval (e.g. a Meko connect timeout) keeps the rows already paid for. */
const writeResults = (partial: boolean) => fs.writeFileSync(file, JSON.stringify({ generated_at: new Date().toISOString(), partial, conditions, nTickets, runs, model: config.model, datapack: { id: datapackId, name: datapackName }, rows }, null, 2));
fs.mkdirSync(outDir, { recursive: true });

let datapackId = config.meko.datapackId;
let datapackName = "(from .env)";
if (config.meko.apiKey && conditions.includes("tiered") && datapackMode === "fresh") {
  const admin = await new Meko({ agentId: "eval" }).connect();
  datapackName = `memorysre-eval-${Date.now().toString(36)}`;
  datapackId = await admin.datapackCreate(datapackName);
  await admin.close();
  console.log(`datapack ${datapackName} ${datapackId}`);
}

for (let run = 1; run <= runs; run++) {
  for (const condition of conditions) {
    const tickets = pickTickets(nTickets);
    const engineerA = "engineer-a", engineerB = "engineer-b";
    const meko = condition === "tiered" && config.meko.apiKey ? await new Meko({ agentId: engineerA, datapackId }).connect() : undefined;
    const memA = new TieredMemory(condition === "tiered" ? meko : undefined, engineerA);
    const memB = new TieredMemory(condition === "tiered" ? meko : undefined, engineerB);
    const seen = new Set<string>();
    const pastFixes: string[] = [];
    for (const t of tickets) {
      await recordTicket({ id: `${t.id}-${condition}-r${run}`, opened_at: t.opened_at, service: t.service, title: t.title, symptom: t.symptom, fault_class: t.fault_class });
      const repeat = seen.has(t.fault_class);
      // Alternate engineers so a repeat is usually seen by the OTHER engineer: that is the shared-memory test.
      const mem = repeat ? memB : memA;
      await fault(t.inject.service, t.inject.name, true);
      await warm();
      const trace: Trace = await investigate({ ticketId: `${t.id}-${condition}-r${run}`, question: t.symptom, memoryMode: condition, meko, memory: mem, engineer: mem.engineer, pastFixesForStuffing: pastFixes, traceDir: traceDir });
      await fault(t.inject.service, t.inject.name, false);
      const correct = trace.diagnosis?.faultClass === t.fault_class && trace.diagnosis?.service === t.inject.service;
      rows.push({ condition, run, ticket: t.id, fault_class: t.fault_class, repeat, variant: t.variant, correct, reused: Boolean(trace.diagnosis?.reusedMemory), recall: trace.recall ? `${trace.recall.outcome}@${trace.recall.tier ?? "-"}` : undefined, ms: trace.ms ?? 0, tokens: trace.tokens.input + trace.tokens.cacheRead + trace.tokens.output, toolCalls: trace.toolCalls.length, turns: trace.turns, error: trace.error });
      writeResults(true);
      console.log(`[${condition} r${run}] ${t.id} ${t.fault_class}${t.variant ? "*" : ""} repeat=${repeat} correct=${correct} reused=${trace.diagnosis?.reusedMemory ?? "-"} recall=${rows.at(-1)!.recall ?? "-"} ${trace.ms}ms ${rows.at(-1)!.tokens}tok ${trace.toolCalls.length} calls${trace.error ? " ERROR " + trace.error.slice(0, 80) : ""}`);
      if (correct && trace.diagnosis) {
        // The human confirms (auto in eval). T0->T1 is automatic; T1->T2 promotion is the review gate, auto-approved here so the second engineer can hit it.
        const r = await resolve({ trace, memory: mem, meko, confirmedBy: mem.engineer });
        if (condition === "tiered" && r.memoryId && meko) await mem.approve([r.memoryId]).catch((e) => console.error("promote failed:", String(e).slice(0, 120)));
        pastFixes.push(r.memoryText);
      }
      seen.add(t.fault_class);
    }
    await meko?.close();
  }
}

writeResults(false);
const summary = conditions.map((c) => {
  const rs = rows.filter((r) => r.condition === c);
  const rep = rs.filter((r) => r.repeat), first = rs.filter((r) => !r.repeat);
  const avg = (a: Row[], k: keyof Row) => (a.length ? Math.round(a.reduce((n, r) => n + Number(r[k] ?? 0), 0) / a.length) : 0);
  return { condition: c, n: rs.length, accuracy: +(rs.filter((r) => r.correct).length / Math.max(1, rs.length)).toFixed(2), first_ms: avg(first, "ms"), repeat_ms: avg(rep, "ms"), first_tokens: avg(first, "tokens"), repeat_tokens: avg(rep, "tokens"), repeat_toolCalls: avg(rep, "toolCalls"), repeat_reuse_rate: +(rep.filter((r) => r.reused).length / Math.max(1, rep.length)).toFixed(2), errors: rs.filter((r) => r.error).length };
});
console.table(summary);
console.log("rows ->", file);
await closeDb();
