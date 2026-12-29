<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/memorysre-dark.svg">
    <img src="docs/brand/memorysre-light.svg" width="400" alt="MemorySRE">
  </picture>
</p>

<p align="center"><strong>Never Solve It Twice</strong></p>
<p align="center">
  <a href="https://memorysre.vercel.app">Explore the replay</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#connect-an-mcp-client">MCP clients</a> ·
  <a href="#benchmark">Benchmark</a> ·
  <a href="GOTCHAS.md">Operational notes</a>
</p>

# MemorySRE

MemorySRE helps on-call engineers diagnose recurring incidents from Claude Code, Codex or another MCP client. It searches [Meko](https://mekodata.ai) for a fix a teammate has already verified. If the evidence does not fit, three specialists investigate metrics, logs and deployments in parallel.

**Try it without credentials.** The [public replay](https://memorysre.vercel.app) shows recorded investigations against a synthetic checkout service. The local demo runs real agent and tool calls against a Docker stack.

## One incident, two engineers

When checkout started returning 502s, the first engineer traced the failure to the payments connection pool. The next engineer's agent retrieved the shared fix and checked it against live metrics.

| Recorded investigation | Tool calls | Elapsed time | Reported tokens |
|---|---:|---:|---:|
| [INC-1001 · First encounter](traces/INC-1001-tiered-mx7xbj8f.json) | 8 | 31.67 s | 24,349 |
| [INC-1002 · Repeat](traces/INC-1002-tiered-mx7xdsfa.json) | 1 | 23.08 s | 9,768 |

This pair illustrates the workflow. The [three-condition benchmark](#benchmark) uses a separate recording.

## How a fix reaches the next engineer

1. **Recall.** Search the four tiers below within an approximate 1,500-token budget.
2. **Verify.** Check the leading candidate against logs or metrics. Investigate further if the service or failure signal differs.
3. **Resolve.** An engineer confirms or corrects the diagnosis. With Meko configured, the agent saves a private fix and a postmortem.
4. **Share.** Explicit approval promotes the fix to collective knowledge for another engineer to retrieve.

| Recall order | Evidence | Scope |
|---|---|---|
| T0 · Session | Facts held in process | Current investigation |
| T1 · Developer | Confirmed fixes from Meko private memory | Filtered by engineer metadata |
| T2 · Team | Approved fixes promoted to collective knowledge | Shared across engineers |
| T3 · Service | Runbooks, service catalog and recent deployments | Knowledge base and Postgres |

The [recall policy](src/memory/tiered.ts) uses separate hit thresholds for private memory (0.45) and shared knowledge (0.80). A high score still requires verification.

> **Privacy.** The demo uses a shared Meko account, so engineer filtering alone cannot guarantee isolation.

## Quickstart

Use Node.js 22 or later, npm and Docker Compose. Skip the clone and directory change if you are already in the repository root. The demo uses ports 8081–8083 and 5433. Investigations and evaluations can incur API charges.

### 1. Configure the project

```sh
git clone https://github.com/ivedmohan/memorysre.git
cd memorysre
npm ci
cp .env.example .env
```

On PowerShell, use `Copy-Item .env.example .env` for the copy step. Keep credentials in your local `.env`.

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Runs the lead agent and specialists |
| `MEKO_API_KEY`, `MEKO_DATAPACK_ID` | Enable durable recall and shared learning |
| `MEMORYSRE_ENGINEER` | Identifies the current engineer in demo metadata |

Without a Meko key, the CLI can use session and service context only. Cross-engineer reuse requires Meko.

### 2. Start the demo

```sh
npm run demo:up
npm run demo:load
```

Keep traffic running. In a second terminal, enable the fault and allow several checkout requests to reach payments before investigating.

```sh
npm run fault -- payments pool_exhausted on
npm run investigate -- --ticket INC-42 --q "Why is checkout returning 502s?"
```

Inspect the JSON response for the affected service, fault class, verification and trace ID. The full trace is written to `traces/`. The CLI flag `--resolve` confirms a new run immediately. Use the MCP workflow below for interactive review of the same investigation.

### 3. Clear the fault

```sh
npm run fault -- payments pool_exhausted off
```

Clear the fault even if the investigation fails. Stop the traffic generator with Ctrl+C. To stop the stack while preserving its volumes, run `docker compose -f demo-app/docker-compose.yml down`. The project's `npm run demo:down` also deletes the demo volumes.

## Connect an MCP client

Choose the command for your client. Start it from the repository root so the [stdio server](src/mcp/server.ts) can resolve the environment file and log paths.

**Claude Code**

```sh
claude mcp add --transport stdio memorysre -- npx tsx "$PWD/src/mcp/server.ts"
```

**Codex CLI**

```sh
codex mcp add memorysre -- npx tsx "$PWD/src/mcp/server.ts"
```

For other stdio clients, use `npm run --silent mcp` with the repository as the working directory. Require confirmation for writes in the client.

> Investigate INC-42. Checkout is returning 502s. Show the recalled evidence, verification and trace ID. Wait for my review before resolving or sharing the fix.

| Task | MCP tools |
|---|---|
| Find prior fixes or start an investigation | `memorysre_recall`, `memorysre_investigate` |
| Inspect the investigation within the same server session | `memorysre_trace` |
| Confirm or correct a diagnosis and save it privately | `memorysre_resolve` |
| Promote a reviewed memory to the team | `memorysre_approve` |
| Check live evidence | `metrics_query`, `log_search`, `deploy_history`, `catalog_sql` |

## Benchmark

The [December 4 results](eval/results/eval-1796391200026.json) cover one run of ten tickets per condition, with five first encounters and five repeats. The agent used Opus 5.5. Values are per-ticket averages unless shown as counts.

| Mode | Correct | First tokens | Repeat tokens | Repeat calls | Repeat time | Reported reuse |
|---|---:|---:|---:|---:|---:|---:|
| Stateless | 10/10 | 34,930 | 33,823 | 10 | 27.24 s | 0/5 |
| All past fixes in prompt | 10/10 | 38,015 | 36,116 | 6 | 23.86 s | 4/5 |
| Tiered recall | 10/10 | 42,150 | 18,970 | 3 | 25.69 s | 4/5 |

Tiered recall used **44% fewer repeat tokens than stateless** and 47% fewer than including all past fixes. It used the most tokens on first encounters. Including all past fixes gave the fastest average repeat time.

Accuracy checks the service and fault class. The benchmark simulates approval and records model-reported reuse. Counts include cache reads and exclude cache writes. See the [individual traces](eval/traces/eval-1796391200026/) before drawing conclusions about cost or fix quality.

### Reproduce the comparison

With the stack running and manual faults cleared, run the following commands. The default tiered evaluation creates a fresh Meko datapack per invocation.

```sh
npm run typecheck
npm run tickets:gen
npm run eval -- --conditions none,stuff,tiered --tickets 10 --runs 1
```

Keep private incident data out of the public replay. The site builder reads local trace files. Check [GOTCHAS.md](GOTCHAS.md) before rebuilding or sharing results.

## Project map

| Path | Responsibility |
|---|---|
| [demo-app/](demo-app/) | Gateway, checkout, payments, fault toggles and Postgres seed |
| [src/mcp/](src/mcp/) | MCP server and tool registration |
| [src/agent/](src/agent/) · [src/tools/](src/tools/) | Lead investigator, specialists and observability tools |
| [src/memory/](src/memory/) · [src/meko/](src/meko/) | Recall policy, durable memory and promotion |
| [src/tickets/](src/tickets/) · [src/eval/](src/eval/) | Synthetic tickets and evaluation harness |
| [site/](site/) | Static replay built from recorded traces |

## Roadmap

Version 0.1.0 supports in-session trace lookup. Planned work includes durable investigation IDs, citations linking verified fixes to earlier incidents, regression evidence from coding agents and a searchable trace timeline.

## Credits

Built for **ContextCon · Theme 02 · Agentic support**.

[Meko](https://mekodata.ai) provides the context layer. [TraceRoot](https://github.com/traceroot-ai/traceroot) informed the dashboard and regression workflow. [fridaySRE](https://devpost.com/software/fridaysre) inspired the IDE and specialist model, [OpenSRE](https://github.com/swapnildahiphale/OpenSRE) the fault-injection approach, and [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory) the human review and sharing concepts.
