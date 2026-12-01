import { writeFileSync } from 'node:fs';
import type { RunSpec } from './types.ts';

/**
 * Claude-style MCP config file (`{ "mcpServers": { name: { command, args, env, alwaysLoad } } }`) next to the run's log.
 * `alwaysLoad`: Claude Code otherwise defers MCP tools behind ToolSearch, so the first use of each plexus tool cost an
 * extra model call on the whole context only to load it (26 such calls in the audited runs).
 */
export function mcpConfigJson(spec: Pick<RunSpec, 'mcp'>): string | null {
  if (!spec.mcp) return null;
  const { name, ...server } = spec.mcp;
  return JSON.stringify({ mcpServers: { [name]: { ...server, alwaysLoad: true } } }, null, 2);
}

export function writeMcpConfig(spec: RunSpec): string | null {
  const json = mcpConfigJson(spec);
  if (!json) return null;
  const file = `${spec.logPath}.mcp.json`;
  writeFileSync(file, json);
  return file;
}

/** Codex `-c` overrides that register the MCP server (TOML values; JSON strings are valid TOML basic strings). */
export function codexMcpOverrides(spec: RunSpec): string[] {
  if (!spec.mcp) return [];
  const k = `mcp_servers.${spec.mcp.name}`;
  const env = `{ ${Object.entries(spec.mcp.env).map(([a, b]) => `${a} = ${JSON.stringify(b)}`).join(', ')} }`;
  return ['-c', `${k}.command=${JSON.stringify(spec.mcp.command)}`, '-c', `${k}.args=${JSON.stringify(spec.mcp.args)}`, '-c', `${k}.env=${env}`];
}

/** The prompt for a CLI without a system-prompt option: system part first. */
export const withSystem = (spec: RunSpec) => (spec.system && !spec.resumeId ? `${spec.system}\n\n${spec.prompt}` : spec.prompt);
