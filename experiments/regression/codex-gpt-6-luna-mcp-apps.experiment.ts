import {
  defineExperiment,
  platformLiteRuntime,
  supabaseMcpServer,
} from '@supabase-evals/core';
import { codexGpt6Luna } from '../presets.js';

// Pin to supabase/mcp#636 (`show_issues`) until it lands on main.
const SHOW_ISSUES_MCP_REVISION = '49d142b10ec61c67cf573e8104cf6fa7959b05a6';

export default defineExperiment({
  ...codexGpt6Luna,
  runtime: platformLiteRuntime({
    mcpServers: [
      supabaseMcpServer({
        revision: SHOW_ISSUES_MCP_REVISION,
        experimentalApps: true,
      }),
    ],
  }),
  skipEval: (ev) => ev.metadata.customMetadata?.mcpApps !== true,
});
