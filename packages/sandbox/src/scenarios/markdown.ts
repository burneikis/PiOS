import { scenario } from "../scenario.ts";
import { say, user } from "../transcript.ts";

const REPLY = `## Where the port comes from

The server reads \`PORT\` first and falls back to **8080**. Three places matter:

- \`src/server.ts\` reads the variable
- \`.env.example\` documents it
- the *Dockerfile* exposes it

\`\`\`ts
const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => console.log(\`listening on \${port}\`));
\`\`\`

> Changing the default also changes the health check in \`deploy/k8s.yaml\`.

---

| file | line |
| --- | --- |
| src/server.ts | 1 |
| deploy/k8s.yaml | 42 |

**What I tested**

| | Result | Time |
|---|:---:|---:|
| Mac app | Debug and universal release builds compile; **never run** on real hardware | 41s |
| Tests | 49 Swift core tests and \`pnpm test\` pass | 8s |
| Pipes | \`a | b\` | 1s |
- **Screenshots:** a list right after the table

To try it locally:

\`\`\`sh
PORT=9000 pnpm dev
curl -s localhost:9000/health
\`\`\``;

export default scenario("markdown", {
  description: "One reply with every markdown block: headings, lists, code, quotes, rules, tables.",
  sessions: [
    {
      id: "sbx-markdown",
      name: "markdown",
      entries: [user("Where is the port configured?"), say(REPLY)],
    },
  ],
});
