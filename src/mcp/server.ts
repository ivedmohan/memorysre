// MemorySRE as an MCP server for Claude Code / Cursor / Codex (stdio).
// claude mcp add memorysre -- npx tsx /abs/path/memorysre/src/mcp/server.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { config } from "../config.js";
import { Meko } from "../meko/client.js";
import { TieredMemory } from "../memory/tiered.js";
import { investigate, resolve, type Trace } from "../agent/investigate.js";
import { logSearch, metricsQuery, deployHistory, catalogSql } from "../tools/index.js";

const meko = config.meko.apiKey ? await new Meko({ agentId: config.engineer }).connect() : undefined;
const memory = new TieredMemory(meko, config.engineer);
const traces = new Map<string, Trace>();
const server = new McpServer({ name: "memorysre", version: "0.1.0" });
const text = (s: unknown) => ({ content: [{ type: "text" as const, text: typeof s === "string" ? s : JSON.stringify(s, null, 2) }] });

server.registerTool("memorysre_recall", { description: "Search tiered memory (session, developer, team, service) for a past incident before investigating. Returns the tier that answered, scores and evidence.", inputSchema: { query: z.string(), service: z.enum(["gateway", "checkout", "payments"]).optional() } },
  async ({ query, service }) => text(await memory.recall(query, { service })));

server.registerTool("memorysre_investigate", { description: "Investigate an incident: recall first, then live tools if memory misses. Returns a diagnosis and a decision trace id.", inputSchema: { ticketId: z.string(), question: z.string(), service: z.enum(["gateway", "checkout", "payments"]).optional() } },
  async ({ ticketId, question, service }) => {
    const trace = await investigate({ ticketId, question, service, memoryMode: "tiered", meko, memory });
    traces.set(trace.id, trace);
    return text({ traceId: trace.id, diagnosis: trace.diagnosis, recall: trace.recall && { outcome: trace.recall.outcome, tier: trace.recall.tier, steps: trace.recall.steps }, tokens: trace.tokens, ms: trace.ms, toolCalls: trace.toolCalls.map((t) => t.name), error: trace.error });
  });

server.registerTool("memorysre_resolve", { description: "Confirm a diagnosis (optionally corrected by the engineer). Writes the fix to the engineer's private memory (T1), stores a postmortem artifact, and proposes promotion to team memory.", inputSchema: { traceId: z.string(), rootCause: z.string().optional(), fix: z.string().optional(), faultClass: z.enum(["pool_exhausted", "bad_deploy", "upstream_latency", "disk_full", "cache_stale", "unknown"]).optional() } },
  async ({ traceId, ...correction }) => {
    const trace = traces.get(traceId);
    if (!trace?.diagnosis) return text({ error: `no diagnosis for trace ${traceId}` });
    const clean = Object.fromEntries(Object.entries(correction).filter(([, v]) => v !== undefined));
    return text(await resolve({ trace, memory, meko, confirmedBy: config.engineer, correction: clean as any }));
  });

server.registerTool("memorysre_approve", { description: "Human review gate: promote private (T1) memories to team (T2) memory in Meko so every engineer's agent can reuse them.", inputSchema: { memoryIds: z.array(z.string()) } },
  async ({ memoryIds }) => text(await memory.approve(memoryIds)));

server.registerTool("memorysre_trace", { description: "Read a decision trace: tiers consulted, scores, gaps, tool calls and tokens.", inputSchema: { traceId: z.string() } },
  async ({ traceId }) => text(traces.get(traceId) ?? { error: "unknown trace" }));

server.registerTool("metrics_query", { description: "Error rate, latency and pool saturation per service.", inputSchema: { service: z.enum(["gateway", "checkout", "payments"]).optional() } }, async ({ service }) => text(await metricsQuery(service)));
server.registerTool("log_search", { description: "Search service JSON logs.", inputSchema: { service: z.string().optional(), level: z.enum(["error", "warn", "info"]).optional(), contains: z.string().optional(), sinceMinutes: z.number().optional(), limit: z.number().optional() } }, async (i) => text(logSearch(i as any)));
server.registerTool("deploy_history", { description: "Recent deploys.", inputSchema: { service: z.string().optional(), limit: z.number().optional() } }, async ({ service, limit }) => text(await deployHistory(service, limit)));
server.registerTool("catalog_sql", { description: "Read-only SELECT over service_catalog and deploy_history.", inputSchema: { sql: z.string() } }, async ({ sql }) => text(await catalogSql(sql)));

await server.connect(new StdioServerTransport());
