// Run once the key is in .env: prints tool names and the raw shape of one search so client.ts parsing can be confirmed.
import { Meko } from "./client.js";
import { config } from "../config.js";
const m = await new Meko({ agentId: config.engineer }).connect();
const tools = await m.listTools();
console.log(`${tools.length} tools:`, tools.join(", "));
console.log("datapacks:", JSON.stringify(await m.call("datapack_list", { limit: 10 })).slice(0, 800));
console.log("memory_search raw:", JSON.stringify(await m.call("memory_search", { query: "connection pool exhausted", limit: 2, agent_id: config.engineer })).slice(0, 1200));
console.log("context_search raw:", JSON.stringify(await m.call("context_search", { query: "connection pool exhausted", limit: 2, agent_id: config.engineer })).slice(0, 1200));
await m.close();
