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
