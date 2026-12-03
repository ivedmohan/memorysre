// The tiered recall policy. This is the part judges have not seen before, so it is explicit and measurable.
//
//   T0 session   : what this investigation already learned (in-process)
//   T1 developer : this engineer's own confirmed fixes      (Meko private memory; memory_search, filtered by metadata.engineer)
//   T2 team      : fixes a human promoted to the team         (memory_promote evicts the memory into the datapack's shared
//                                                             knowledge base; knowledgebase_search returns it with source=memory)
//   T3 service   : runbooks + catalog                         (knowledge base documents + Postgres)
//
// Walk T0 -> T3 under one token budget. A hit at or above HIT_THRESHOLD ends the walk early.
// A miss is: nothing above threshold, or Meko reporting a low match_quality. Misses escalate; a miss at T3 means "investigate live".
import { Meko, type MemoryHit } from "../meko/client.js";
import { serviceCatalog, deployHistory } from "../tools/catalog.js";

// Two score scales (measured 2026-12-03, see GOTCHAS):
//   memory_search.score   : ~0.51 for a near-verbatim query, ~0.48 for a paraphrase  -> T1 thresholds
//   knowledgebase_search  : rerank_score ~0.999 for the same promoted text            -> T2/T3 thresholds
export const T1_HIT = Number(process.env.MEMORYSRE_T1_HIT ?? 0.45);
export const T1_WEAK = Number(process.env.MEMORYSRE_T1_WEAK ?? 0.3);
export const KB_HIT = Number(process.env.MEMORYSRE_KB_HIT ?? 0.8);
export const KB_WEAK = Number(process.env.MEMORYSRE_KB_WEAK ?? 0.5);
export const HIT_THRESHOLD = T1_HIT; // T0 uses the T1 scale
export const WEAK_THRESHOLD = T1_WEAK;
export const RECALL_TOKEN_BUDGET = Number(process.env.MEMORYSRE_RECALL_BUDGET ?? 1500);

export type Tier = "T0" | "T1" | "T2" | "T3";

export interface TierStep { tier: Tier; queried: boolean; hits: number; bestScore: number; outcome: "hit" | "weak" | "miss" | "skipped"; ms: number; chars: number }
export interface RecallResult {
  outcome: "hit" | "weak" | "miss";
  tier?: Tier;
  evidence: Array<{ tier: Tier; score: number; text: string; id?: string; metadata: Record<string, unknown> }>;
  steps: TierStep[];
  tokensApprox: number;
  gap?: string;
}

export interface SessionFact { text: string; score: number; metadata: Record<string, unknown> }

const approxTokens = (s: string) => Math.ceil(s.length / 4);

export class TieredMemory {
  private session: SessionFact[] = []; // T0
  constructor(private meko: Meko | undefined, readonly engineer: string) {}

  rememberInSession(fact: SessionFact) { this.session.push(fact); }

  // Only confirmed fixes written by learn() count as T1. Meko also auto-extracts memories from every conversation_add_message
  // (symptom summaries with no fix, no metadata.kind); those are excluded so a recall hit always carries a fix.
  private own(m: MemoryHit) { return !m.promoted && m.metadata?.kind === "fix" && m.metadata?.engineer === this.engineer; }

  async recall(query: string, opts: { service?: string; ticketId?: string } = {}): Promise<RecallResult> {
    const steps: TierStep[] = [];
    const evidence: RecallResult["evidence"] = [];
    let budget = RECALL_TOKEN_BUDGET;
    const take = (tier: Tier, items: Array<{ score: number; text: string; id?: string; metadata: Record<string, unknown> }>) => {
      for (const it of items) {
        const t = approxTokens(it.text);
        if (t > budget) break;
        budget -= t;
        evidence.push({ tier, ...it });
      }
    };
    const decide = (tier: Tier, items: Array<{ score: number }>, started: number, chars: number, hit = T1_HIT, weak = T1_WEAK): TierStep => {
      const best = items.reduce((m, i) => Math.max(m, i.score), 0);
      const outcome: TierStep["outcome"] = best >= hit ? "hit" : best >= weak ? "weak" : "miss";
      return { tier, queried: true, hits: items.length, bestScore: +best.toFixed(3), outcome, ms: Date.now() - started, chars };
    };

    // T0 session
    let t = Date.now();
    const q = query.toLowerCase();
    // T0 is scoped to the ticket being investigated: facts from other tickets belong to T1, not the session.
    const t0 = this.session.filter((f) => (opts.ticketId ? f.metadata?.ticketId === opts.ticketId : true) && q.split(/\W+/).some((w) => w.length > 3 && f.text.toLowerCase().includes(w)));
    const s0 = decide("T0", t0, t, t0.reduce((n, f) => n + f.text.length, 0));
    steps.push(s0);
    take("T0", t0.map((f) => ({ ...f })));
    if (s0.outcome === "hit") return { outcome: "hit", tier: "T0", evidence, steps, tokensApprox: RECALL_TOKEN_BUDGET - budget };

    let kbDocs: Array<{ score: number; text: string; metadata: Record<string, unknown> }> = [];
    if (!this.meko) {
      steps.push({ tier: "T1", queried: false, hits: 0, bestScore: 0, outcome: "skipped", ms: 0, chars: 0 });
      steps.push({ tier: "T2", queried: false, hits: 0, bestScore: 0, outcome: "skipped", ms: 0, chars: 0 });
    } else {
      // T1: this engineer's private memories (one account in the demo, so filter by metadata.engineer ourselves)
      t = Date.now();
      const all = await this.meko.memorySearch(query, 8);
      const mine = all.filter((m) => this.own(m));
      const s1 = decide("T1", mine, t, mine.reduce((n, m) => n + m.text.length, 0));
      steps.push(s1);
      take("T1", mine.filter((m) => m.score >= T1_WEAK));
      if (s1.outcome === "hit") return { outcome: "hit", tier: "T1", evidence, steps, tokensApprox: RECALL_TOKEN_BUDGET - budget };

      // T2: promoted learnings. T3 documents come back from the same call and are kept for the T3 step.
      t = Date.now();
      const kb = await this.meko.knowledgeSearch(query, 6);
      const team = kb.filter((k) => k.promotedFromMemory).map((k) => ({ score: k.score, text: k.text, id: k.memoryId, metadata: { tier: "T2", promoted: true, agentId: k.agentId, kbId: k.id } }));
      kbDocs = kb.filter((k) => !k.promotedFromMemory).map((k) => ({ score: k.score, text: k.text, metadata: { tier: "T3", source: "knowledge_base", documentId: k.documentId } }));
      const s2 = decide("T2", team, t, team.reduce((n, m) => n + m.text.length, 0), KB_HIT, KB_WEAK);
      steps.push(s2);
      take("T2", team.filter((m) => m.score >= KB_WEAK));
      if (s2.outcome === "hit") return { outcome: "hit", tier: "T2", evidence, steps, tokensApprox: RECALL_TOKEN_BUDGET - budget };
    }

    // T3: runbook documents (from the knowledge base call above) + catalog and deploy history from Postgres.
    t = Date.now();
    const t3: Array<{ score: number; text: string; metadata: Record<string, unknown> }> = [...kbDocs];
    let gap: string | undefined;
    if (this.meko && !kbDocs.length) gap = "no runbook matched in the knowledge base";
    const catalog = await serviceCatalog(opts.service);
    const deploys = await deployHistory(opts.service, 3);
    const catalogText = `catalog: ${JSON.stringify(catalog)} | recent deploys: ${JSON.stringify(deploys.map((d) => ({ service: d.service, version: d.version, minutes_ago: d.minutes_ago, change: d.change_summary })))}`;
    t3.push({ score: 0.4, text: catalogText, metadata: { source: "postgres" } });
    const s3 = decide("T3", t3, t, t3.reduce((n, x) => n + x.text.length, 0), KB_HIT, KB_WEAK);
    steps.push(s3);
    take("T3", t3);
    const weakStep = steps.find((s) => s.outcome === "weak");
    return {
      outcome: weakStep ? "weak" : "miss",
      tier: weakStep?.tier,
      evidence, steps, tokensApprox: RECALL_TOKEN_BUDGET - budget, gap,
    };
  }

  /** Promotion T0 -> T1 happens automatically when an incident is confirmed resolved. T1 -> T2 needs a human (approve()). */
  async learn(fix: { ticketId: string; service: string; faultClass: string; symptom: string; rootCause: string; fix: string; verification: string; conversationId?: string }) {
    const text = [
      `INCIDENT FIX for ${fix.service} (${fix.faultClass})`,
      `Symptom: ${fix.symptom}`,
      `Root cause: ${fix.rootCause}`,
      `Fix: ${fix.fix}`,
      `Verified by: ${fix.verification}`,
    ].join("\n");
    this.rememberInSession({ text, score: 1, metadata: { tier: "T0", ticketId: fix.ticketId } });
    if (!this.meko) return { memoryId: undefined, text };
    const r = await this.meko.memoryAdd(text, { kind: "fix", tier: "T1", engineer: this.engineer, service: fix.service, fault_class: fix.faultClass, ticket_id: fix.ticketId, confirmed: true }, fix.conversationId);
    const memoryId = (r as any)?.id ?? (r as any)?.memory_id ?? (Array.isArray((r as any)?.results) ? (r as any).results[0]?.id : undefined);
    return { memoryId: memoryId ? String(memoryId) : undefined, text };
  }

  /** The human review gate: an engineer approves, and the memory becomes team (T2) memory in Meko. */
  async approve(memoryIds: string[]) {
    if (!this.meko) throw new Error("Meko not configured");
    return this.meko.memoryPromote(memoryIds);
  }
}
