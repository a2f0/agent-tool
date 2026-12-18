import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Tests never read the developer's own ~/.config/agent-tool/config.json or
// telemetry.json: point XDG_CONFIG_HOME at a directory nothing creates.
process.env.XDG_CONFIG_HOME = path.join(tmpdir(), `agent-tool-test-no-user-config-${process.pid}`);
delete process.env.AGENT_TOOL_USER_CONFIG;
delete process.env.AGENT_TOOL_TELEMETRY_CONFIG;

// Tests never write to the developer's real review ledger: route every test
// process into a disposable per-PID directory and remove it on exit.
const isolatedReviewsDir = path.join(tmpdir(), `agent-tool-test-reviews-${process.pid}`);
process.env.AGENT_TOOL_REVIEWS_DIR = isolatedReviewsDir;
process.on("exit", () => {
  try {
    rmSync(isolatedReviewsDir, { recursive: true, force: true });
  } catch {}
});
