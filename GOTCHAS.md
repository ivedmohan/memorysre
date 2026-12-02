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
