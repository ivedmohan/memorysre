# Gotchas (read before touching anything)

Non-obvious things hit while building. Add to this list; never delete.

## Meko
- Auth to `https://mcp.mekodata.ai/mcp` is `Authorization: Bearer <api key>` over Streamable HTTP. Key from Meko Settings > API Keys. Goes in `.env` as `MEKO_API_KEY`, never in code or chat.
- Memory tools have **no private/shared flag**. A memory is private to the writer until `memory_promote` moves it to Collective Memory. That is our T1 -> T2 edge. `agent_id` is for trace attribution only and does **not** filter `memory_search`.
- In the demo both engineers share one Meko account, so T1 isolation is enforced by our own `metadata.engineer` filter in `src/memory/tiered.ts`. T2 is Meko's real promotion. Say this honestly in the README and video.
- `context_search` returns `match_quality` (High >= 0.75, Mid >= 0.50, Low) and `agent_hint`. `memory_search` returns `results[]` ordered by `score` with `raw_similarity_score`. Exact field names of each hit are **unverified**: run `npx tsx src/meko/probe.ts` once the key is in and fix the parsers in `src/meko/client.ts` if the shapes differ.
- Self-learning (`selflearning_*`) logs only `context_search` calls, not `memory_search`. Owners/maintainers only. That is why T3 uses `context_search`.
- Free tier quotas are **one-time, never reset**: 1,000 memory searches, 1,000 context searches, 10,000 memory adds. One tiered investigation = 1 memory_search + 1 context_search. A 3-condition x 36-ticket x 10-run eval would burn ~360 of each (only the tiered condition hits Meko). Ask for the credit upgrade in the ContextCon Discord channel before the full eval, or pay $25 for Standard for a month.
- "Postgres inside the context" = Meko AMP: a Postgres database inside a datapack. Owner-only to create; public endpoint needs your IP /24 allow-listed; password shown once. `DATABASE_URL` is the only thing to change to move the catalog there. Not yet tried.
- Traces, learnings and the trace viewer are **portal features**, not MCP tools. Our own decision trace lives in `traces/*.json`; the video should show both.

### Measured on 2026-12-03 (probe against the real datapack)
- **Every tool needs `conversation_id`**, even `datapack_list`. The client opens one conversation per process and injects it.
- Meko's knowledge-base rerank score is **not fault-class discriminative** in this domain (every fix is about "checkout failing"). Measured 2026-12-04 in the 10-ticket eval: true matches 0.952-0.971, false matches on cold tickets 0.903 and 0.99. No threshold separates them, so T2 results are candidates and the lead agent verifies with one cheap tool call before reusing. Hits are only declared above `KB_HIT` for bookkeeping.
- `knowledgebase_search` applies a server-side relevance cutoff: a paraphrased symptom ("payment never completes" vs "502s, error rate climbing") returned **zero** results, not a low score. Each resolved repeat stores the fix again with the new symptom wording, so recall widens with use.
- Demo app: the fault toggle used to write `fault X ENABLED` at warn level into the service log, which leaked the answer to any agent that read warn logs (the `stuff` baseline found disk_full that way). Removed 2026-12-04; toggles go to stderr only. Eval results before commit 87dfaea+1 are tainted for disk_full.
- Anthropic API: a `stop_reason: "refusal"` can land mid-investigation on plain SRE content (1 of 30 runs). It is the streaming safety classifier, not the model's judgement; `investigate()` retries once from scratch.
- Prompt caching: `cache_control` on the lead's system block caches system + tool definitions across turns (measured: 3.5k cache-read tokens on a 3-turn repeat). Specialist prompts are under the 1,024-token minimum, so they are not cached.
- Meko **auto-extracts memories from every `conversation_add_message`** (e.g. "On December 3, 2026, the user reported incident ticket INC-1005..."). They have `agent_id` but no custom metadata and no fix. T1 recall filters to `metadata.kind === "fix"` written by `learn()`, otherwise symptom summaries score as hits. Measured 2026-12-04: 6 fixes produced 18 memories.
- **Promoted memories cannot be deleted over MCP** (GH #314), so the shared knowledge base only grows. The eval creates a fresh datapack per run (`datapack_create`) instead of cleaning up; `--datapack default` reuses the one in `.env`.
- T0 (session) is scoped to the current ticket id. Before this, a keyword match against any earlier fix in the same process returned score 1 and short-circuited recall.
- `metadata` must be a JSON **string**, not an object. `plan` on conversation_add_message must stay a real **list** (stringifying it fails pydantic validation: `plan.list[str] Input should be a valid list`). The client stringifies metadata only.
- Tool output arrives as `structuredContent = {"result": "<json string>"}`. The client unwraps it.
- `memory_search` returns every memory in the datapack regardless of `agent_id`; hits carry `metadata`, `score`, `raw_similarity_score`, `agent_id`, `run_id`. Score for a near-verbatim query was 0.51, paraphrase 0.48. `match_quality` is lowercase (`mid`).
- **`memory_promote` evicts the memory from the private store** and inserts it into the shared knowledge base (Learnings). After promotion it no longer appears in `memory_search`; `knowledgebase_search` returns it as a chunk with `metadata_filters.source = "memory"`, `memory_id`, `agent_id` and a `rerank_score` (0.999 for the same text). That is why T2 reads the knowledge base. `context_search`'s `knowledge_base` bucket came back empty for the same query, so do not rely on it for T2.
- Promoted memories **cannot be deleted or edited over MCP** (their error cites GH #314 / MEKO-220). Use the Cloud UI Learnings tab. One probe learning about pool_exhausted was promoted by accident on 2026-12-03 and must be deleted there before any eval.
- `memory_get_all` does not take `limit`.
- `context_search` returns `token_savings` ({tokens_sent, tokens_saved}); worth showing in the video.

## Anthropic SDK (1.16)
- Tool runner iteration cap is `max_iterations` inside the params object, not a second `options` argument.
- `betas: ["server-side-fallback-2026-07-01"], fallbacks: "default"` is on every request so a safety refusal falls back instead of killing the run.
- Opus 5.5 defaults to effort `medium`; specialists run at `low`. Thinking cannot be disabled on 5.5, so do not add `thinking: {type:"disabled"}`.
- Forced `tool_choice` is a 400 on Opus 5.5. The prompt tells the model to call `submit_diagnosis` exactly once instead.
- No `ANTHROPIC_API_KEY` on this machine and no `ant` CLI. Put a key in `.env`.

## Demo app
- `pool_exhausted` leaks a slot per request, so it needs ~5 requests of traffic before 503s start. `warm()` in the eval sends 12.
- `disk_full` only affects the log file: metrics stay green, which is the point of that scenario.
- `cache_stale` fails only on the second request per sku (first fills the cache with a wrong price).
- `/metrics.json` exposes `active_faults`; `src/tools/metrics.ts` strips it so the agent cannot cheat. Do not add it back.
- Logs are on a shared bind mount `./logs`, read directly by `log_search`. No docker socket needed.
- Postgres is on host port **5433** to avoid the Homebrew Postgres on 5432.

## Eval
- A "repeat" ticket is investigated by engineer-b while engineer-a solved the first one. That only works in tiered mode if the eval auto-approves promotion (it does). In the live demo the approval is manual.
- Correctness = fault class AND service match the injected fault. The variant ticket (pool_exhausted on checkout instead of payments) tests generalisation: a memory hit for the class with the wrong service should be corrected by the one verification call.
