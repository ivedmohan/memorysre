// Bundles the committed eval results, traces and tickets into site/data.json for the static replay page.
// Every number on the page comes from these files; nothing is typed by hand.
// Usage: node site/build.mjs [eval/results/<file>.json]  (default: newest results file)
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(new URL(".", import.meta.url).pathname, "..");
const resultsDir = path.join(root, "eval/results");
const resultsFile = process.argv[2] ?? fs.readdirSync(resultsDir).filter((f) => f.endsWith(".json")).sort().map((f) => path.join(resultsDir, f)).at(-1);
const results = JSON.parse(fs.readFileSync(resultsFile, "utf8"));
const tickets = JSON.parse(fs.readFileSync(path.join(root, "tickets/tickets.json"), "utf8")).tickets;
const slim = (t) => ({
  id: t.id, ticketId: t.ticketId, engineer: t.engineer, memoryMode: t.memoryMode, question: t.question, startedAt: t.startedAt, ms: t.ms, turns: t.turns,
  tokens: t.tokens, toolCalls: t.toolCalls.map((c) => ({ name: c.name, ms: c.ms })), specialistsDispatched: t.specialistsDispatched,
  recall: t.recall ? { outcome: t.recall.outcome, tier: t.recall.tier, tokensApprox: t.recall.tokensApprox, gap: t.recall.gap, steps: t.recall.steps,
    evidence: t.recall.evidence.map((e) => ({ tier: e.tier, score: e.score, text: e.text.slice(0, 700) })) } : undefined,
  diagnosis: t.diagnosis, error: t.error, mekoConversationId: t.mekoConversationId, learned: t.learned,
});
const load = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => slim(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))));
const evalTraces = load(path.join(root, "eval/traces", path.basename(resultsFile, ".json"))).filter((t) => t.ticketId.endsWith("-r1")); // traces of this run only
const demoTraces = load(path.join(root, "traces")).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
const out = {
  built_at: new Date().toISOString(), results_file: path.relative(root, resultsFile), results, tickets: tickets.map(({ id, service, title, symptom, fault_class, inject, variant }) => ({ id, service, title, symptom, fault_class, inject, variant })),
  evalTraces, demoTraces, repo: "https://github.com/ivedmohan/memorysre", meko: { console: "https://cloud.mekodata.ai/datapacks", datapack: results.datapack },
};
fs.writeFileSync(path.join(root, "site/data.json"), JSON.stringify(out));
console.log(`site/data.json: ${out.results.rows.length} rows, ${evalTraces.length} eval traces, ${demoTraces.length} demo traces, ${(fs.statSync(path.join(root, "site/data.json")).size / 1024).toFixed(0)} KB from ${out.results_file}`);
