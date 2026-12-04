# MemorySRE: never solve it twice

An SRE assistant that lives in your IDE (Claude Code, Cursor, Codex) as an MCP server. It investigates incidents with observability tools, and it remembers every fix across engineers and sessions through [Meko](https://mekodata.ai) as the context layer.

Memory is organised like a CPU cache:

| Tier | Holds | Where |
|---|---|---|
| T0 session | what this investigation already learned | in process |
| T1 developer | this engineer's confirmed fixes | Meko private memory |
| T2 team | fixes a human approved for everyone | Meko Collective Memory (`memory_promote`) |
| T3 service | runbooks, catalog, deploy history | Meko knowledge base + Postgres |

Recall walks T0 to T3 under a token budget. A hit at or above 0.75 ends the walk; a miss escalates, and a miss at T3 sends three specialist agents (metrics, logs, deploys) to the live system in parallel. A confirmed fix is written to T1 automatically; promotion to T2 needs a human.

ContextCon: Remember Everything (YugabyteDB, HackerEarth), Theme 02.

## Run it

```bash
cp .env.example .env     # add ANTHROPIC_API_KEY, MEKO_API_KEY, MEKO_DATAPACK_ID
npm install
npm run demo:up          # gateway -> checkout -> payments + Postgres (ports 8081-8083, 5433)
npm run tickets:gen      # 36 synthetic tickets -> tickets/tickets.json
npm run demo:load        # background traffic (separate terminal)
npm run fault -- payments pool_exhausted on
npm run investigate -- --ticket INC-1 --q "checkout is failing with 502s" --resolve
npm run fault -- payments pool_exhausted off
```

Connect to Claude Code:

```bash
claude mcp add memorysre -- npx tsx "$PWD/src/mcp/server.ts"
```

Tools: `memorysre_recall`, `memorysre_investigate`, `memorysre_resolve`, `memorysre_approve`, `memorysre_trace`, plus the raw `metrics_query`, `log_search`, `deploy_history`, `catalog_sql`.

## Evaluate

```bash
npm run eval -- --conditions none,stuff,tiered --tickets 10 --runs 1
```

Replays the ticket set under three conditions (stateless, context stuffing, tiered Meko), alternating engineers so a repeat is seen by someone else. Reports accuracy, time, tokens and tool calls for first-time vs repeat incidents. Results in `eval/results/`, per-run traces in `eval/traces/`.

## Results so far

Live replay of these runs: **https://memorysre.vercel.app** (static page built from the committed results and traces by `node site/build.mjs`; nothing on it is typed by hand).

Measured 2026-12-04 with the code at this commit (lead tool budget and prompt caching on), 10 generated tickets per condition (5 first-time, 5 repeats of the same fault class, repeats seen by the other engineer), Opus 5.5, one run, fresh Meko datapack. Rows: `eval/results/eval-1796391200026.json`; per-call traces: `eval/traces/eval-1796391200026/`. The earlier run at a8a9fc3 (`eval-1796327928639`) is kept alongside.

| condition | accuracy | first-time tokens | repeat tokens | repeat tool calls | repeats that reused a fix |
|---|---|---|---|---|---|
| none (stateless) | 1.0 | 34,930 | 33,823 | 10 | 0 / 5 |
| stuff (all past fixes in the prompt) | 1.0 | 38,015 | 36,116 | 6 | 4 / 5 |
| tiered (MemorySRE on Meko) | 1.0 | 42,150 | 18,970 | 3 | 4 / 5 |

Tool calls include the specialists' calls; averages are per ticket. On repeats, tiered uses 44% fewer tokens than stateless and 47% fewer than stuffing; the four tiered reuses each took exactly one tool call (9.7k to 18.3k tokens). The one tiered repeat that did not reuse memory is a paraphrase ("payment never completes" vs "502s, error rate climbing") that falls below Meko's knowledge-search cutoff, in both runs; the fix is stored again with the new wording on resolve, so the next repeat hits. Stuffing reuses often but still runs the specialists (6 calls on average), and its reuse rate swung between 1/5 and 4/5 across runs because nothing ranks the pasted fixes. First-time tiered cost is higher than stateless because knowledge-search candidates are not fault-class discriminative (see GOTCHAS) and the lead spends one call verifying them.

## Layout

```
demo-app/   three Node services with runtime fault injection, Postgres seed
src/tools   log_search, metrics_query, deploy_history, catalog_sql
src/meko    Meko MCP client + probe
src/memory  tiered recall policy (the core idea)
src/agent   lead agent, three specialists, resolve/learn
src/mcp     MCP server for the IDE
src/tickets synthetic ticket generator (labelled generated)
src/eval    baseline vs Meko harness
```

Seed data, tickets and fault scenarios are generated for the demo and labelled as such.
