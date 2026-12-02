// Live 5-hour and weekly quota of a Claude account home, read through Claude Code's control protocol (no model call).
//   node bench/quota.ts <account home>
import { readClaudeStatus } from '../src/server/adapters/claude-control.ts';

const home = process.argv[2];
if (!home) { console.error('usage: node bench/quota.ts <account home>'); process.exit(2); }
const s = await readClaudeStatus({ id: 'q', provider: 'claude', label: 'q', home } as any);
console.log(JSON.stringify({ loggedIn: s.loggedIn, version: s.version, primary: s.quota?.primary, secondary: s.quota?.secondary, plan: s.quota?.plan, models: s.models.map(m => m.id) }));
