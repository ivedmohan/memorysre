// The lead agent. Recall first; on a miss, dispatch three specialists (metrics, logs, deploys) in parallel; diagnose; learn.
// memoryMode selects the evaluation condition:
//   "none"   (A) stateless, no memory at all
//   "stuff"  (B) context stuffing: every past fix is pasted into the system prompt
//   "tiered" (C) MemorySRE: tiered recall on Meko
import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { Meko } from "../meko/client.js";
import { TieredMemory, type RecallResult } from "../memory/tiered.js";
import { logSearch, metricsQuery, deployHistory, catalogSql, resolveTicket } from "../tools/index.js";

export type MemoryMode = "none" | "stuff" | "tiered";

export interface Diagnosis { service: string; faultClass: string; rootCause: string; fix: string; confidence: number; verification: string; reusedMemory: boolean }

export interface Trace {
  id: string; ticketId: string; engineer: string; memoryMode: MemoryMode; question: string; startedAt: string; finishedAt?: string; ms?: number;
  recall?: RecallResult; specialistsDispatched: boolean; toolCalls: Array<{ name: string; ms: number; args: unknown }>;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; turns: number; model: string;
  diagnosis?: Diagnosis; mekoConversationId?: string; learned?: { memoryId?: string }; error?: string;
}

const SYSTEM = `You are MemorySRE, an on-call assistant for a three-service checkout stack (gateway -> checkout -> payments) backed by Postgres.
Work like a careful SRE: form a hypothesis, verify it with tool evidence, and never state a number you did not read from a tool result.
Process:
1. If a recall result is provided with outcome "hit" or "weak" and it contains a past INCIDENT FIX, treat it as the leading hypothesis: verify it with ONE cheap tool call (metrics_query or log_search). If it holds, call submit_diagnosis with reusedMemory=true. If the evidence contradicts it (different service or error), fall through to step 2.
2. Otherwise call dispatch_specialists once, read all three reports, run at most two more tool calls if something is still ambiguous, then call submit_diagnosis.
3. The fix must be an action an engineer can take now (restart X, roll back Y to version Z, raise pool size, clear cache, free disk).
4. uptime_s in metrics is only how long the container has been up. It is not evidence of a deploy, a restart or a leak; deploy_history is the only source for deploys.
Always finish by calling submit_diagnosis exactly once.`;

const SPECIALISTS = {
  metrics: "You are the metrics specialist. Call metrics_query for all services, then report in under 120 words: which service has the highest error rate or latency, saturation signals (pool_in_use vs pool_max, disk_used_pct, log_write_errors_total), and the most likely failing hop.",
  logs: "You are the logs specialist. Call log_search for level=error in the last 15 minutes (optionally per service), then report in under 120 words: the dominant error message verbatim, which service emits it first in the chain, any stack or ENOSPC/timeout clues, and if a service has gone quiet, the timestamp of its last line.",
  deploys: "You are the change specialist. Call deploy_history and, if useful, catalog_sql on service_catalog/deploy_history, then report in under 120 words: any deploy in the last 60 minutes, what it changed, and whether it plausibly explains the symptom.",
};

function makeTools(ctx: { trace: Trace; client: Anthropic; memory: TieredMemory; onDiagnosis: (d: Diagnosis) => void }) {
  const timed = async <T>(name: string, args: unknown, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try { return await fn(); } finally { ctx.trace.toolCalls.push({ name, ms: Date.now() - t, args }); }
  };

  const metrics = betaZodTool({
    name: "metrics_query", description: "Current error rate, latency percentiles and pool saturation for one service or all.",
    inputSchema: z.object({ service: z.enum(["gateway", "checkout", "payments"]).optional() }),
    run: (i) => timed("metrics_query", i, async () => JSON.stringify(await metricsQuery(i.service))),
  });
  const logs = betaZodTool({
    name: "log_search", description: "Search JSON logs from the shared log volume. Returns newest first.",
    inputSchema: z.object({ service: z.enum(["gateway", "checkout", "payments"]).optional(), level: z.enum(["error", "warn", "info"]).optional(), contains: z.string().optional(), sinceMinutes: z.number().optional(), limit: z.number().optional() }),
    run: (i) => timed("log_search", i, async () => JSON.stringify(logSearch(i))),
  });
  const deploys = betaZodTool({
    name: "deploy_history", description: "Recent deploys with author and change summary, newest first.",
    inputSchema: z.object({ service: z.enum(["gateway", "checkout", "payments"]).optional(), limit: z.number().optional() }),
    run: (i) => timed("deploy_history", i, async () => JSON.stringify(await deployHistory(i.service, i.limit ?? 5))),
  });
  const sql = betaZodTool({
    name: "catalog_sql", description: "Read-only SELECT against service_catalog(name, owner_team, port, upstreams, slo_availability, slo_p95_ms, runbook_url) and deploy_history(service, version, deployed_at, author, change_summary).",
    inputSchema: z.object({ sql: z.string() }),
    run: (i) => timed("catalog_sql", i, async () => JSON.stringify(await catalogSql(i.sql))),
  });

  const dispatch = betaZodTool({
    name: "dispatch_specialists", description: "Run the metrics, logs and deploy specialists in parallel and return their three reports.",
    inputSchema: z.object({ symptom: z.string().describe("one line describing what the engineer sees") }),
    run: (i) => timed("dispatch_specialists", i, async () => {
      ctx.trace.specialistsDispatched = true;
      const run = async (name: keyof typeof SPECIALISTS, tools: any[]) => {
        const runner = ctx.client.beta.messages.toolRunner({
          model: config.model, max_tokens: 4000, system: SPECIALISTS[name], tools,
          output_config: { effort: "low" }, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
          messages: [{ role: "user", content: `Symptom: ${i.symptom}` }],
          max_iterations: 4 } as any);
        let text = "";
        for await (const msg of runner) { addUsage(ctx.trace, msg); text = msg.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n"); }
        return `${name.toUpperCase()} REPORT:\n${text}`;
      };
      const reports = await Promise.all([run("metrics", [metrics]), run("logs", [logs]), run("deploys", [deploys, sql])]);
      return reports.join("\n\n");
    }),
  });

  const submit = betaZodTool({
    name: "submit_diagnosis", description: "Final answer. Call exactly once.",
    inputSchema: z.object({
      service: z.enum(["gateway", "checkout", "payments"]), faultClass: z.enum(["pool_exhausted", "bad_deploy", "upstream_latency", "disk_full", "cache_stale", "unknown"]),
      rootCause: z.string(), fix: z.string(), confidence: z.number().min(0).max(1), verification: z.string().describe("the tool evidence that confirms it"), reusedMemory: z.boolean(),
    }),
    run: async (d) => { ctx.onDiagnosis(d); return "recorded"; },
  });
  // The lead gets budgeted copies of the raw tools: one direct call before dispatch_specialists (the memory verification),
  // two after. Specialists use the unbudgeted tools. Measured 2026-12-04: without this the lead ran 8 direct calls before
  // dispatching and one cold investigation cost 70k tokens.
  let directBefore = 0, directAfter = 0;
  const resetBudget = () => { directBefore = 0; directAfter = 0; };
  const budgeted = (t: any) => ({ ...t, run: async (i: any) => {
    const denied = !ctx.trace.specialistsDispatched
      ? (directBefore++ >= 1 ? "BUDGET: direct tool calls before dispatch_specialists are limited to one. Call dispatch_specialists now." : undefined)
      : (directAfter++ >= 2 ? "BUDGET: no more tool calls. Call submit_diagnosis with the evidence you already have." : undefined);
    if (denied) { ctx.trace.toolCalls.push({ name: `${t.name}:budget_denied`, ms: 0, args: i }); return denied; }
    return t.run(i);
  } });
  return { metrics, logs, deploys, sql, dispatch, submit, lead: { metrics: budgeted(metrics), logs: budgeted(logs), deploys: budgeted(deploys), sql: budgeted(sql) }, resetBudget };
}

function addUsage(trace: Trace, msg: any) {
  trace.turns++;
  const u = msg.usage ?? {};
  trace.tokens.input += u.input_tokens ?? 0;
  trace.tokens.output += u.output_tokens ?? 0;
  trace.tokens.cacheRead += u.cache_read_input_tokens ?? 0;
  trace.tokens.cacheWrite += u.cache_creation_input_tokens ?? 0;
}

export interface InvestigateOptions { ticketId: string; question: string; service?: string; memoryMode: MemoryMode; engineer?: string; meko?: Meko; memory?: TieredMemory; pastFixesForStuffing?: string[]; traceDir?: string }

export async function investigate(opts: InvestigateOptions): Promise<Trace> {
  const engineer = opts.engineer ?? config.engineer;
  const client = new Anthropic();
  const memory = opts.memory ?? new TieredMemory(opts.memoryMode === "tiered" ? opts.meko : undefined, engineer);
  const trace: Trace = {
    id: `${opts.ticketId}-${opts.memoryMode}-${Date.now().toString(36)}`, ticketId: opts.ticketId, engineer, memoryMode: opts.memoryMode, question: opts.question,
    startedAt: new Date().toISOString(), specialistsDispatched: false, toolCalls: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, turns: 0, model: config.model,
  };
  const t0 = Date.now();
  let diagnosis: Diagnosis | undefined;
  const tools = makeTools({ trace, client, memory, onDiagnosis: (d) => (diagnosis = d) });

  try {
    if (opts.meko && opts.memoryMode === "tiered") {
      trace.mekoConversationId = await opts.meko.conversationCreate(`${opts.ticketId}: ${opts.question}`, { ticket_id: opts.ticketId, engineer });
    }
    let userContent = `Ticket ${opts.ticketId}. ${opts.question}`;
    let system = SYSTEM;
    if (opts.memoryMode === "tiered") {
      const recall = await memory.recall(opts.question, { service: opts.service, ticketId: opts.ticketId });
      trace.recall = recall;
      userContent += `\n\nRECALL (${recall.outcome}${recall.tier ? ` at ${recall.tier}` : ""}, ~${recall.tokensApprox} tokens${recall.gap ? `, gap: ${recall.gap}` : ""}):\n` +
        (recall.evidence.length ? recall.evidence.map((e) => `[${e.tier} score=${e.score.toFixed(2)}] ${e.text}`).join("\n---\n") : "(nothing relevant)");
    } else if (opts.memoryMode === "stuff" && opts.pastFixesForStuffing?.length) {
      system += `\n\nPAST INCIDENTS (all of them, unranked):\n${opts.pastFixesForStuffing.join("\n---\n")}`;
    }

    // A "refusal" stop is the API's streaming classifier, not the agent's judgement; it is retried once from scratch.
    for (let attempt = 1; ; attempt++) {
      const runner = client.beta.messages.toolRunner({
        model: config.model, max_tokens: 8000,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }], // prompt cache: system + tool definitions are identical across turns
        tools: [tools.dispatch, tools.lead.metrics, tools.lead.logs, tools.lead.deploys, tools.lead.sql, tools.submit],
        output_config: { effort: "medium" }, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
        messages: [{ role: "user", content: userContent }],
        max_iterations: 8 } as any);
      let refused = false;
      for await (const msg of runner) {
        addUsage(trace, msg);
        if (msg.stop_reason === "refusal") refused = true;
      }
      if (!refused) break;
      if (attempt >= 2) throw new Error("model refused twice");
      trace.toolCalls.push({ name: "retry_after_refusal", ms: 0, args: { attempt } });
      diagnosis = undefined; trace.specialistsDispatched = false; tools.resetBudget();
    }
    if (!diagnosis) throw new Error("agent finished without submit_diagnosis");
    trace.diagnosis = diagnosis;

    if (opts.meko && trace.mekoConversationId) {
      await opts.meko.conversationAddMessage(trace.mekoConversationId, userContent, JSON.stringify(diagnosis), {
        reasoning: `recall=${trace.recall?.outcome}@${trace.recall?.tier ?? "-"}; specialists=${trace.specialistsDispatched}; toolCalls=${trace.toolCalls.length}`,
        plan: trace.toolCalls.map((t) => t.name), metadata: { ticket_id: opts.ticketId, memory_mode: opts.memoryMode, recall_steps: trace.recall?.steps },
      });
      await opts.meko.trackTokenUsage(trace.mekoConversationId, { input: trace.tokens.input + trace.tokens.cacheRead, output: trace.tokens.output, model: config.model, name: "investigate" });
    }
  } catch (e) {
    trace.error = String(e);
  }
  trace.finishedAt = new Date().toISOString();
  trace.ms = Date.now() - t0;
  const dir = opts.traceDir ?? path.resolve(process.cwd(), "traces");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${trace.id}.json`), JSON.stringify(trace, null, 2));
  return trace;
}

/** Called when the engineer confirms the diagnosis. Writes T1 memory (auto) and the ticket row; proposes promotion. */
export async function resolve(opts: { trace: Trace; memory: TieredMemory; meko?: Meko; confirmedBy: string; correction?: Partial<Diagnosis> }) {
  const d = { ...opts.trace.diagnosis!, ...opts.correction };
  const learned = await opts.memory.learn({
    ticketId: opts.trace.ticketId, service: d.service, faultClass: d.faultClass, symptom: opts.trace.question,
    rootCause: d.rootCause, fix: d.fix, verification: `${d.verification} (confirmed by ${opts.confirmedBy})`, conversationId: opts.trace.mekoConversationId,
  });
  await resolveTicket(opts.trace.ticketId, d.rootCause, d.fix);
  opts.trace.learned = { memoryId: learned.memoryId };
  let postmortem: unknown;
  if (opts.meko) {
    const md = `# Postmortem ${opts.trace.ticketId}\n\n**Service:** ${d.service}  \n**Class:** ${d.faultClass}  \n**Confirmed by:** ${opts.confirmedBy}\n\n## Symptom\n${opts.trace.question}\n\n## Root cause\n${d.rootCause}\n\n## Fix\n${d.fix}\n\n## Evidence\n${d.verification}\n\n## Investigation\n${opts.trace.toolCalls.map((t) => `- ${t.name} (${t.ms}ms)`).join("\n")}\n\nTokens: ${JSON.stringify(opts.trace.tokens)}  \nRecall: ${opts.trace.recall?.outcome ?? "n/a"} ${opts.trace.recall?.tier ?? ""}\n`;
    postmortem = await opts.meko.artifactPut(`postmortem-${opts.trace.ticketId}.md`, md, "text/markdown", opts.trace.mekoConversationId);
  }
  return { memoryId: learned.memoryId, memoryText: learned.text, postmortem, proposal: learned.memoryId ? `Promote memory ${learned.memoryId} to team memory? (approve <id>)` : "Meko not configured: nothing to promote" };
}
