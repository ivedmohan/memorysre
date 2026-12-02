// Steady background traffic so metrics and logs show symptoms. Ctrl-C to stop.
const url = process.env.GATEWAY_URL || "http://localhost:8081";
let n = 0, errs = 0;
setInterval(async () => {
  const sku = Math.random() < 0.5 ? "sku-1" : "sku-2";
  try {
    const r = await fetch(`${url}/checkout?sku=${sku}`);
    n++; if (r.status >= 500) errs++;
  } catch { n++; errs++; }
  if (n % 20 === 0) process.stdout.write(`\r${n} requests, ${errs} errors`);
}, 250);
