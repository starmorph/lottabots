import { writeFile } from 'node:fs/promises';
import { qualificationEvidence } from '../src/providers/qualification.ts';
const [manifest, output, ...extra] = process.argv.slice(2);
if (!manifest || !output || extra.length)
  throw new Error('Usage: npm run models:catalog -- <manifest.json> <new-catalogue.json>');
const evidence = await qualificationEvidence(manifest);
// Never replace a deployed catalogue accidentally. Activation is a separate operator step.
await writeFile(output, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(
  `Validated ${evidence.reports.length} model qualifications. No runtime configuration changed.`,
);
