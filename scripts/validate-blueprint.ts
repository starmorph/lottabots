import { readFile } from 'node:fs/promises';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parse } from 'yaml';

// Fork PRs can run the public schema check without a Render credential.
const schemaUrl = 'https://render.com/schema/render.yaml.json';
const response = await fetch(schemaUrl, { signal: AbortSignal.timeout(30_000) });
if (!response.ok) throw new Error(`Render schema request failed (HTTP ${response.status})`);
const schema: unknown = await response.json();
if (!schema || typeof schema !== 'object' || !('$id' in schema) || schema.$id !== schemaUrl)
  throw new Error('Unexpected Render schema');
const config: unknown = parse(await readFile(new URL('../render.yaml', import.meta.url), 'utf8'));
const validator = new Ajv2020({ strict: false, allErrors: true });
validator.addFormat('uri', (value: string) => URL.canParse(value));
const validate = validator.compile({ ...schema, $id: schema.$id });
if (!validate(config)) throw new Error(validator.errorsText(validate.errors, { separator: '\n' }));
console.log('render.yaml matches the Render Blueprint schema');
