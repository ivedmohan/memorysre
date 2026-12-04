// Meko client over its remote MCP server (Streamable HTTP + bearer key).
// Every Meko primitive the project uses goes through here so the eval can swap it for a no-op.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config, requireMeko } from "../config.js";

export interface MemoryHit { id?: string; text: string; score: number; rawSimilarity?: number; metadata: Record<string, unknown>; promoted?: boolean }

export interface KnowledgeHit { id: string; text: string; documentId?: string; score: number; rank?: number; distance?: number; promotedFromMemory: boolean; memoryId?: string; agentId?: string; metadata: Record<string, unknown> }

export interface ContextHit { source: "memory" | "knowledge_base" | "conversation"; text: string; score?: number; metadata?: Record<string, unknown> }
export interface ContextResult { matchQuality: string; agentHint: string; hits: ContextHit[]; tokenSavings?: unknown; raw: unknown }

type ToolResult = { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown; isError?: boolean };

/** TCP/TLS-level failures worth retrying (Meko refused connects intermittently on 2026-12-04); never retries a Meko tool error. */
const isTransportError = (e: any) => /fetch failed|ECONNRESET|UND_ERR|ETIMEDOUT|socket hang up/i.test(String(e?.message) + String(e?.cause?.code ?? ""));

export class Meko {
  private client?: Client;
  readonly datapackId: string;
  readonly agentId: string;
  calls = 0;
  /** Meko requires conversation_id on almost every tool. One is opened lazily per client and reused unless a call passes its own. */
  private defaultConversationId?: string;

  constructor(opts: { agentId: string; datapackId?: string }) {
    this.agentId = opts.agentId;
    this.datapackId = opts.datapackId ?? config.meko.datapackId;
  }

  async connect(): Promise<this> {
    requireMeko();
    const transport = new StreamableHTTPClientTransport(new URL(config.meko.url), {
      requestInit: { headers: { Authorization: `Bearer ${config.meko.apiKey}`, "User-Agent": "memorysre/0.1" } },
    });
    for (let attempt = 1; ; attempt++) {
      this.client = new Client({ name: "memorysre", version: "0.1.0" });
      try { await this.client.connect(transport); return this; }
      catch (e: any) {
        if (!isTransportError(e) || attempt >= 4) throw e;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  }

  async close() { await this.client?.close(); }

  async listTools(): Promise<string[]> {
    const r = await this.client!.listTools();
    return r.tools.map((t) => t.name);
  }

  /** Raw tool call. Parses the JSON text Meko returns. */
  async call<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
    if (!this.client) throw new Error("Meko client not connected");
    this.calls++;
    if (name !== "conversation_create" && !args.conversation_id) {
      this.defaultConversationId ??= await this.conversationCreate(`memorysre session ${this.agentId} ${new Date().toISOString()}`, { kind: "session", engineer: this.agentId });
      args = { ...args, conversation_id: this.defaultConversationId };
    }
    // Meko wants metadata as a JSON string, but plan as a real list (measured 2026-12-04).
    if (args.metadata && typeof args.metadata === "object") args = { ...args, metadata: JSON.stringify(args.metadata) };
    const payload = { ...args, ...(this.datapackId ? { datapack_id: this.datapackId } : {}) };
    // Meko's MCP endpoint occasionally refuses the TCP connect (UND_ERR_CONNECT_TIMEOUT, measured 2026-12-04 mid-eval); retry transport errors only.
    let res!: ToolResult;
    for (let attempt = 1; ; attempt++) {
      try { res = (await this.client.callTool({ name, arguments: payload })) as ToolResult; break; }
      catch (e: any) {
        if (!isTransportError(e) || attempt >= 4) throw e;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    const text = (res.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    if (res.isError) throw new Error(`meko ${name}: ${text.slice(0, 500)}`);
    let parsed: any = res.structuredContent;
    if (parsed === undefined) { try { parsed = JSON.parse(text); } catch { return text as unknown as T; } }
    // Meko wraps tool output as {"result": "<json string>"}; unwrap once.
    if (parsed && typeof parsed === "object" && "result" in parsed && Object.keys(parsed).length === 1) {
      const inner = parsed.result;
      if (typeof inner === "string") { try { parsed = JSON.parse(inner); } catch { parsed = inner; } } else parsed = inner;
    }
    if (parsed && typeof parsed === "object" && typeof parsed.error === "string") throw new Error(`meko ${name}: ${parsed.error} ${parsed.detail ?? ""}`.trim());
    return parsed as T;
  }

  // ---- memory ---------------------------------------------------------------
  async memoryAdd(text: string, metadata: Record<string, unknown>, conversationId?: string) {
    return this.call<{ id?: string; memory_id?: string; results?: unknown }>("memory_add", {
      text, metadata, agent_id: this.agentId, ...(conversationId ? { conversation_id: conversationId } : {}),
    });
  }

  async memorySearch(query: string, limit = 5): Promise<MemoryHit[]> {
    const r = await this.call<any>("memory_search", { query, limit, agent_id: this.agentId });
    const list: any[] = Array.isArray(r) ? r : r?.results ?? r?.memories ?? [];
    return list.map((m) => ({
      id: m.id ?? m.memory_id,
      text: m.memory ?? m.text ?? m.content ?? JSON.stringify(m),
      score: Number(m.score ?? m.relevance ?? 0),
      rawSimilarity: m.raw_similarity_score,
      metadata: m.metadata ?? {},
      promoted: Boolean(m.promoted ?? m.is_promoted ?? m.collective ?? m.metadata?.promoted),
    }));
  }

  async memoryPromote(memoryIds: string[], conversationId?: string) {
    return this.call("memory_promote", { memory_ids: memoryIds, agent_id: this.agentId, ...(conversationId ? { conversation_id: conversationId } : {}) });
  }

  async memoryDelete(memoryId: string) { return this.call("memory_delete_by_id", { memory_id: memoryId }); }

  // ---- knowledge base: promoted learnings (source=memory) and uploaded runbooks live here -----------------
  async knowledgeSearch(query: string, limit = 5): Promise<KnowledgeHit[]> {
    const r = await this.call<any>("knowledgebase_search", { query, limit });
    const list: any[] = r?.results ?? [];
    return list.map((k) => ({
      id: k.id, text: k.chunk_text ?? k.text ?? "", documentId: k.document_id,
      score: Number(k.rerank_score ?? (k.rank ? Math.min(1, k.rank * 10) : 0)), rank: k.rank, distance: k.distance,
      promotedFromMemory: k.metadata_filters?.source === "memory", memoryId: k.metadata_filters?.memory_id, agentId: k.metadata_filters?.agent_id, metadata: k.metadata_filters ?? {},
    }));
  }

  // ---- context (memory + knowledge + conversations in one call) ---------------
  async contextSearch(query: string, opts: { limit?: number; forceSource?: string; conversationId?: string } = {}): Promise<ContextResult> {
    const r = await this.call<any>("context_search", {
      query, limit: opts.limit ?? 5, agent_id: this.agentId,
      ...(opts.forceSource ? { force_source: opts.forceSource } : {}),
      ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
    });
    const hits: ContextHit[] = [];
    const buckets = r?.results ?? r ?? {};
    for (const source of ["memory", "knowledge_base", "conversation"] as const) {
      const bucket = buckets?.[source];
      const items: any[] = Array.isArray(bucket) ? bucket : bucket?.hits ?? bucket?.results ?? bucket?.items ?? [];
      for (const it of items) hits.push({ source, text: it.memory ?? it.text ?? it.content ?? it.chunk ?? JSON.stringify(it), score: it.score, metadata: it.metadata });
    }
    return { matchQuality: String(r?.match_quality ?? "unknown").toLowerCase(), agentHint: String(r?.agent_hint ?? ""), hits, tokenSavings: r?.token_savings, raw: r };
  }

  // ---- conversations and traces -----------------------------------------------
  /** Creates an isolated datapack (its own memories, knowledge base and Postgres). Used by the eval so promoted learnings from one run never leak into the next. */
  async datapackCreate(name: string): Promise<string> {
    const r = await this.call<any>("datapack_create", { name }); // only `name` is accepted (no description)
    const inner = typeof r?.result === "string" ? JSON.parse(r.result) : r?.result ?? r;
    const id = inner?.datapack_id ?? inner?.id ?? inner?.datapack?.id;
    if (!id) throw new Error(`datapack_create returned no id: ${JSON.stringify(r).slice(0, 300)}`);
    return String(id);
  }

  async conversationCreate(title: string, metadata: Record<string, unknown> = {}): Promise<string> {
    const r = await this.call<any>("conversation_create", { title, agent_id: this.agentId, metadata });
    const inner = typeof r?.result === "string" ? JSON.parse(r.result) : r?.result ?? r;
    const id = inner?.conversation_id ?? inner?.id ?? inner?.conversation?.id;
    if (!id) throw new Error(`conversation_create returned no id: ${JSON.stringify(r).slice(0, 300)}`);
    return String(id);
  }

  async conversationAddMessage(conversationId: string, input: string, output: string, extra: { reasoning?: string; plan?: string[]; metadata?: Record<string, unknown> } = {}) {
    return this.call("conversation_add_message", { conversation_id: conversationId, input, output, agent_id: this.agentId, ...extra });
  }

  async trackTokenUsage(conversationId: string, usage: { input: number; output: number; model: string; name: string }) {
    return this.call("track_token_usage", {
      conversation_id: conversationId, name: usage.name, model: usage.model,
      input_tokens: usage.input, output_tokens: usage.output, total_tokens: usage.input + usage.output,
    });
  }

  // ---- artifacts (postmortems) ---------------------------------------------------
  async artifactPut(filename: string, content: string, contentType = "text/markdown", conversationId?: string) {
    return this.call<any>("artifact_put", {
      filename, content_type: contentType, content_base64: Buffer.from(content, "utf8").toString("base64"),
      agent_id: this.agentId, ...(conversationId ? { conversation_id: conversationId } : {}),
    });
  }

  // ---- self-learning gaps (our "miss" signal) ----------------------------------------
  async shortfalls(last = 10) {
    return this.call<any>("selflearning_shortfalls", { last });
  }
}
