import { tmpdir } from "node:os";
import path from "node:path";

// Tests never read the developer's own ~/.config/agent-tool/config.json, which
// may disable reviewers: point XDG_CONFIG_HOME at a directory nothing creates.
process.env.XDG_CONFIG_HOME = path.join(tmpdir(), `agent-tool-test-no-user-config-${process.pid}`);
delete process.env.AGENT_TOOL_USER_CONFIG;
