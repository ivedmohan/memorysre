// Prints parsed shapes and exercises add -> search -> promote -> search -> delete. Safe to re-run.
import { Meko } from "./client.js";
import { config } from "../config.js";
const m = await new Meko({ agentId: config.engineer }).connect();
const show = (label: string, v: unknown) => console.log(`\n== ${label}\n${JSON.stringify(v).slice(0, 900)}`);
const add: any = await m.memoryAdd("PROBE: INCIDENT FIX for payments (pool_exhausted). Symptom: checkout 502s. Root cause: pg pool leaked. Fix: restart payments and raise pool max.", { kind: "probe", engineer: config.engineer, tier: "T1" });
const id = add?.results?.[0]?.id; show("memory_add id", id);
await new Promise((r) => setTimeout(r, 2500));
show("memory_search parsed", await m.memorySearch("checkout 502 connection pool exhausted", 3));
show("memory_search other phrasing", (await m.memorySearch("orders failing at payment step, gateway 502", 3)).map((h) => ({ score: h.score, promoted: h.promoted })));
const ctx = await m.contextSearch("checkout 502 connection pool exhausted", { limit: 3 });
show("context_search parsed", { matchQuality: ctx.matchQuality, hint: ctx.agentHint, tokenSavings: ctx.tokenSavings, hits: ctx.hits.map((h) => ({ source: h.source, score: h.score })) });
show("memory_promote raw", await m.memoryPromote([id]));
await new Promise((r) => setTimeout(r, 2500));
show("memory_search after promote (raw first hit)", ((await m.call<any>("memory_search", { query: "checkout 502 connection pool exhausted", limit: 2, agent_id: "engineer-b" }))?.results ?? []).map((r: any) => ({ id: r.id, score: r.score, agent_id: r.agent_id, promoted: r.promoted, is_collective: r.is_collective, keys: Object.keys(r) })));
show("datapack counts", (({ memory_count, collective_memory_count, learnings_count }) => ({ memory_count, collective_memory_count, learnings_count }))(await m.call<any>("datapack_describe", {})));
show("memory_delete", await m.memoryDelete(id));
await m.close();
