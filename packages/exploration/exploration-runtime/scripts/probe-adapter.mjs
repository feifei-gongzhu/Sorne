import { boot } from '@deepseek-ai/dsh-app-boot';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
const PROOF = fileURLToPath(new URL('../test/profile/proof.patch.yml', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'probe-'));
process.env.DSH_HOME = home;
const ctx = await boot('probe', PROOF, [], (h) => { h.provide('profileContext', { name: 'probe', dir: join(home,'profiles','probe'), home, cwd: process.cwd() }) });
const service = ctx.exploration;
const { project } = await service.domain.createProject({ actor:'p', name:'probe', scopeRules:{deny:[]} });
try {
  service.ensureLlmProvider(`exploration:${project.id}:orchestrator`);
  console.log('ensure ok');
} catch (e) {
  console.log('ensure THREW:', e.code, e.message);
}
const llm = ctx.get('llm', false);
console.log('adapter keys:', [...(llm.adapters?.keys?.() ?? [])]);
console.log('adapter.providerInfo sync?', llm.adapters?.values?.().next?.().value?.adapter ? 'yes' : 'n/a');
await ctx.fiber.dispose();
