// Prints datapack counts. npx tsx src/meko/status.ts
import { Meko } from "./client.js";
const m = await new Meko({ agentId: "engineer-a" }).connect();
const d: any = await m.call("datapack_describe", {});
console.log(JSON.stringify({ memory_count: d.memory_count, collective: d.collective_memory_count, learnings: d.learnings_count, knowledge: d.knowledge_count }));
console.log("kb hits for 'pool exhausted':", (await m.knowledgeSearch("pool exhausted", 3)).length);
await m.close(); process.exit(0);
