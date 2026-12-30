// No Pi or model access. A small process speaking just the test cases' RPC records.
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";

const mode = process.argv[2];
const descendant = mode === "descendant" || mode === "detached"
  ? spawn("bash", ["-c", "exec sleep 60"], { stdio: "ignore", detached: mode === "detached" }) : undefined;
if (mode === "stubborn") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
const send = record => process.stdout.write(JSON.stringify(record) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type: command } = JSON.parse(line);
  if (command === "steer") continue; // pending until shutdown
  if (command === "abort" && mode === "crash") process.exit(23);
  const data = command === "get_state"
    ? { sessionId: String(process.pid), ...(descendant ? { descendantPid: descendant.pid } : {}), model: { provider: "fixture", id: mode }, thinkingLevel: "off" }
    : command === "prompt" ? { disposition: "started" }
    : command === "get_entries" ? { entries: [] } : { cancelled: false };
  send({ id, type: "response", command, success: true, data });
  if (command !== "prompt") continue;
  if (mode === "crash") {
    process.stdout.write("", () => process.exit(23));
  }
  if (mode === "normal") {
    send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } });
    send({ type: "agent_settled", aborted: false });
  }
}
