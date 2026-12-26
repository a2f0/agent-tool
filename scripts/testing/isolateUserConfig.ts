import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Tests never read the developer's own ~/.config/agent-tool/config.json or
// telemetry.json: point XDG_CONFIG_HOME at a directory nothing creates.
process.env.XDG_CONFIG_HOME = path.join(tmpdir(), `agent-tool-test-no-user-config-${process.pid}`);
delete process.env.AGENT_TOOL_USER_CONFIG;
delete process.env.AGENT_TOOL_TELEMETRY_CONFIG;

// Tests never write to the developer's real review ledger or cooldowns: route
// every test process into disposable per-PID paths and remove them on exit.
const isolatedReviewsDir = path.join(tmpdir(), `agent-tool-test-reviews-${process.pid}`);
const isolatedCooldownsFile = path.join(tmpdir(), `agent-tool-test-cooldowns-${process.pid}.json`);
process.env.AGENT_TOOL_REVIEWS_DIR = isolatedReviewsDir;
process.env.AGENT_TOOL_COOLDOWNS_FILE = isolatedCooldownsFile;
process.on("exit", () => {
  try {
    rmSync(isolatedReviewsDir, { recursive: true, force: true });
    rmSync(isolatedCooldownsFile, { force: true });
  } catch {}
});
