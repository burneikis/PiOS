import { hostilePage } from "../hostile-page.ts";
import { scenario } from "../scenario.ts";
import { say, user } from "../transcript.ts";

const PLAN = `# Checkout in one page

Three steps become one, and paying with a saved card takes a single tap.

## What changes

1. The address and the card sit on the same page.
2. The total updates as you type.
3. An error stays beside the field it is about.

| Step | Now | Then |
|---|---:|---:|
| Taps to pay | 9 | 3 |
| Pages | 4 | 1 |

> The old pages stay up behind a flag for two weeks.

\`\`\`ts
export const onePage = flag("checkout.one-page");
\`\`\`
`;

const MOCKUP = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Checkout mockup</title>
<style>
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: #f6f4ef; color: #22201c; }
  main { max-width: 420px; margin: 0 auto; padding: 28px 20px; }
  h1 { font-size: 24px; margin: 0 0 16px; }
  .card { background: #fff; border-radius: 14px; padding: 16px; margin-bottom: 12px; box-shadow: 0 1px 3px #0002; }
  .row { display: flex; justify-content: space-between; align-items: center; }
  button { font: inherit; border: 0; border-radius: 10px; background: #1f6f54; color: #fff; padding: 12px 16px; }
  .step { background: #e9e5da; color: inherit; width: 40px; padding: 8px 0; }
  .pay { width: 100%; }
</style>
</head>
<body>
<main>
  <h1>Your order</h1>
  <div class="card row"><span>Coffee beans</span><span><button class="step" id="less">-</button> <b id="count">2</b> <button class="step" id="more">+</button></span></div>
  <div class="card row"><span>Total</span><b id="total">$36.00</b></div>
  <button class="pay" id="pay">Pay now</button>
  <p><a href="https://example.com/returns?from=mockup">How returns work</a></p>
</main>
<script>
  let count = 2;
  const draw = () => {
    document.getElementById("count").textContent = count;
    document.getElementById("total").textContent = "$" + (count * 18).toFixed(2);
  };
  document.getElementById("less").onclick = () => { count = Math.max(0, count - 1); draw(); };
  document.getElementById("more").onclick = () => { count++; draw(); };
  document.getElementById("pay").onclick = (e) => { e.target.textContent = "Paid"; };
</script>
</body>
</html>
`;

const CHART = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180" font-family="system-ui" font-size="12">
  <title>Taps to pay</title>
  <text x="20" y="28" font-size="15" font-weight="600">Taps to pay</text>
  <rect x="80" y="50" width="207" height="34" rx="6" fill="#c9c3b4"/><text x="20" y="72">Now</text><text x="262" y="72">9</text>
  <rect x="80" y="100" width="69" height="34" rx="6" fill="#1f6f54"/><text x="20" y="122">Then</text><text x="130" y="122" fill="#fff">3</text>
</svg>
`;

const PATCH = `diff --git a/src/checkout.ts b/src/checkout.ts
index 3b18e51..a1c9f02 100644
--- a/src/checkout.ts
+++ b/src/checkout.ts
@@ -1,5 +1,5 @@
 export function pages(): string[] {
-  return ["cart", "address", "card", "review"];
+  return ["checkout"];
 }
`;

export default scenario("artifacts", {
  description: "Things an agent made to look at: a document, a page, a drawing, a patch and a file.",
  active: "sbx-artifacts",
  sessions: [
    {
      id: "sbx-artifacts",
      name: "checkout",
      repo: {
        base: { "src/checkout.ts": 'export function pages(): string[] {\n  return ["cart", "address", "card", "review"];\n}\n' },
        untracked: {
          "out/plan.md": PLAN, "out/mockup.html": MOCKUP, "out/chart.svg": CHART, "out/one-page.patch": PATCH,
          // Not shown until asked for. It calls the daemon the Mac's UI tests run, which would answer.
          "out/hostile.html": hostilePage("http://127.0.0.1:4333"),
        },
      },
      entries: [user("How could checkout be shorter? Show me."), say("One page instead of four. I'll put a plan and a mockup together.")],
      say: ["SHOW_ARTIFACT out/plan.md | out/mockup.html | out/chart.svg | out/one-page.patch: One page, as a patch | src/checkout.ts"],
    },
  ],
});
