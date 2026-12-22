import assert from 'node:assert/strict';
import { record } from '../../shared/contracts/validation.ts';

// Deliberately conservative OpenAI strict subset. New keywords require review.
export function checkStrictSchema(value: unknown, path: string): void {
  const schema = record(value);
  const supported = new Set(['type','description','title','properties','required','additionalProperties','items','enum','anyOf','minLength','maxLength','pattern','format','minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf','minItems','maxItems']);
  for (const keyword of Object.keys(schema))
    assert.ok(supported.has(keyword), `${path}: unsupported ${keyword}`);
  if (Array.isArray(schema.anyOf)) schema.anyOf.forEach((child, index) => checkStrictSchema(child, `${path}.anyOf[${index}]`));
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('object')) {
    assert.equal(schema.additionalProperties, false, path);
    assert.deepEqual(schema.required, Object.keys(record(schema.properties)), path);
    for (const [name, child] of Object.entries(record(schema.properties)))
      checkStrictSchema(child, `${path}.${name}`);
  }
  if (types.includes('array')) checkStrictSchema(schema.items, `${path}[]`);
  if (types.includes('null') && Array.isArray(schema.enum))
    assert.ok(schema.enum.includes(null), `${path}: optional enum must admit null`);
}
