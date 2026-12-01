import { join } from 'node:path';
import type { McpServerSpec } from '../adapters/types.ts';
import { PLAN_TOOL } from '../adapters/plan.ts';
import { appRoot } from '../paths.ts';

/** The `plexus` MCP server (plexus-mcp.ts, run by this same Node or Electron binary) with the given environment. */
export function plexusMcp(env: Record<string, string>): McpServerSpec {
  return {
    name: 'plexus', command: process.execPath, args: [join(appRoot, 'src', 'server', 'mcp', 'plexus-mcp.ts')],
    env: { ...env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
  };
}

/** Only the checklist tool, which needs no connection to the daemon (when Plexus runs without its API, e.g. in tests). */
export const taskMcp = (): McpServerSpec => plexusMcp({ PLEXUS_TOOLS: PLAN_TOOL });

/**
 * What a task agent gets: the coordinator's whole tool list, of which it can call only the checklist tool. The tool
 * schemas head every request, so the same list everywhere lets a task fork or resume the coordinator's conversation (and
 * a fix or checkpoint resume a forked one) without the provider re-caching the whole conversation.
 */
export const agentMcp = (): McpServerSpec => plexusMcp({ PLEXUS_CALLABLE: PLAN_TOOL });
