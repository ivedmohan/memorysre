// The tiered recall policy. This is the part judges have not seen before, so it is explicit and measurable.
//
//   T0 session   : what this investigation already learned (in-process)
//   T1 developer : this engineer's own confirmed fixes      (Meko private memory, agent_id = engineer)
//   T2 team      : fixes a human promoted to the team         (Meko Collective Memory via memory_promote)
//   T3 service   : runbooks + catalog                         (Meko knowledge base + Postgres)
//
// Walk T0 -> T3 under one token budget. A hit at or above HIT_THRESHOLD ends the walk early.
// A miss is: nothing above threshold, or Meko reporting a low match_quality. Misses escalate; a miss at T3 means "investigate live".
import { Meko, type MemoryHit } from "../meko/client.js";
import { serviceCatalog, deployHistory } from "../tools/catalog.js";

export const HIT_THRESHOLD = Number(process.env.MEMORYSRE_HIT_THRESHOLD ?? 0.75); // Meko's "High" band
export const WEAK_THRESHOLD = 0.5;                                                  // Meko's "Mid" band floor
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

  private own(m: MemoryHit) { return !m.promoted && (m.metadata?.engineer === this.engineer || m.metadata?.engineer === undefined); }

  async recall(query: string, opts: { service?: string } = {}): Promise<RecallResult> {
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
    const decide = (tier: Tier, items: Array<{ score: number }>, started: number, chars: number): TierStep => {
      const best = items.reduce((m, i) => Math.max(m, i.score), 0);
      const outcome: TierStep["outcome"] = best >= HIT_THRESHOLD ? "hit" : best >= WEAK_THRESHOLD ? "weak" : "miss";
      return { tier, queried: true, hits: items.length, bestScore: +best.toFixed(3), outcome, ms: Date.now() - started, chars };
    };

    // T0 session
    let t = Date.now();
    const q = query.toLowerCase();
    const t0 = this.session.filter((f) => q.split(/\W+/).some((w) => w.length > 3 && f.text.toLowerCase().includes(w)));
    const s0 = decide("T0", t0, t, t0.reduce((n, f) => n + f.text.length, 0));
    steps.push(s0);
    take("T0", t0.map((f) => ({ ...f })));
    if (s0.outcome === "hit") return { outcome: "hit", tier: "T0", evidence, steps, tokensApprox: RECALL_TOKEN_BUDGET - budget };

    if (!this.meko) {
      steps.push({ tier: "T1", queried: false, hits: 0, bestScore: 0, outcome: "skipped", ms: 0, chars: 0 });
      steps.push({ tier: "T2", queried: false, hits: 0, bestScore: 0, outcome: "skipped", ms: 0, chars: 0 });
    } else {
      // One Meko search serves T1 and T2: results carry whether they were promoted. Split, then walk in order.
      t = Date.now();
      const all = await this.meko.memorySearch(query, 8);
      const mine = all.filter((m) => this.own(m));
      const team = all.filter((m) => m.promoted || (m.metadata?.tier === "T2"));
      const s1 = decide("T1", mine, t, mine.reduce((n, m) => n + m.text.length, 0));
      steps.push(s1);
      take("T1", mine.filter((m) => m.score >= WEAK_THRESHOLD));
      if (s1.outcome === "hit") return { outcome: "hit", tier: "T1", evidence, steps, tokensApprox: RECALL_TOKEN_BUDGET - budget };

      t = Date.now();
      const s2 = decide("T2", team, t, team.reduce((n, m) => n + m.text.length, 0));
      steps.push(s2);
      take("T2", team.filter((m) => m.score >= WEAK_THRESHOLD));
      if (s2.outcome === "hit") return { outcome: "hit", tier: "T2", evidence, steps, tokensApprox: RECALL_TOKEN_BUDGET - budget };
    }

    // T3: knowledge base (runbooks) + catalog. Always consulted on a miss; it rarely answers alone but frames the investigation.
    t = Date.now();
    const t3: Array<{ score: number; text: string; metadata: Record<string, unknown> }> = [];
    let gap: string | undefined;
    if (this.meko) {
      try {
        const ctx = await this.meko.contextSearch(query, { limit: 3, forceSource: "knowledge_base" });
        for (const h of ctx.hits) t3.push({ score: h.score ?? (ctx.matchQuality === "High" ? 0.8 : ctx.matchQuality === "Mid" ? 0.6 : 0.3), text: h.text, metadata: { source: h.source, ...h.metadata } });
        if (ctx.matchQuality && ctx.matchQuality !== "High") gap = `meko: ${ctx.matchQuality} match. ${ctx.agentHint}`.trim();
      } catch (e) { gap = `knowledge search failed: ${String(e).slice(0, 120)}`; }
    }
    const catalog = await serviceCatalog(opts.service);
    const deploys = await deployHistory(opts.service, 3);
    const catalogText = `catalog: ${JSON.stringify(catalog)} | recent deploys: ${JSON.stringify(deploys.map((d) => ({ service: d.service, version: d.version, minutes_ago: d.minutes_ago, change: d.change_summary })))}`;
    t3.push({ score: 0.4, text: catalogText, metadata: { source: "postgres" } });
    const s3 = decide("T3", t3, t, t3.reduce((n, x) => n + x.text.length, 0));
    steps.push(s3);
    take("T3", t3);
    const best = Math.max(...steps.map((s) => s.bestScore));
    return {
      outcome: best >= HIT_THRESHOLD ? "hit" : best >= WEAK_THRESHOLD ? "weak" : "miss",
      tier: best >= WEAK_THRESHOLD ? steps.find((s) => s.bestScore === best)?.tier : undefined,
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
