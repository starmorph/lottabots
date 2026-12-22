import type { SkillOperationRecord } from '../../shared/contracts/skill-operation.ts';
import { skillSummary, validateSkillFiles } from '../skills/catalog.ts';
import type { Store } from '../store.ts';
type Context = Pick<Store, 'query' | 'transaction' | 'task' | 'bot' | 'skills'>;
export async function skillOperation(
  this: Context,
  taskId: string,
  callId: string,
): Promise<SkillOperationRecord> {
  return (
    await this.query<{
      json: import('../../shared/contracts/skill-operation.ts').SkillOperationRecord;
    }>('SELECT json FROM skill_operations WHERE task_id=$1 AND call_id=$2', [taskId, callId])
  )[0]?.json;
}
export async function saveSkillOperation(
  this: Context,
  operation: import('../../shared/contracts/skill-operation.ts').SkillOperationRecord,
): Promise<SkillOperationRecord> {
  return this.transaction(async () => {
    if ((await this.task(operation.taskId)).deletedAt) return operation;
    await this.query(
      'INSERT INTO skill_operations(task_id,call_id,json) VALUES ($1,$2,$3) ON CONFLICT(task_id,call_id) DO UPDATE SET json=excluded.json',
      [operation.taskId, operation.callId, operation],
    );
    return operation;
  });
}
export async function installSkills(
  this: Context,
  botId: string,
  items: unknown,
  provenance: {
    source?: string;
    revision?: string;
    cliVersion?: string;
    taskId?: string;
    callId?: string;
  },
) {
  return this.transaction(async () => {
    await this.bot(botId);
    const validated = validateSkillFiles(items, { installed: true });
    const old = (await this.skills(botId, true)).filter(
      (s) => !s.bundled && !validated.some((v) => v.name === s.name),
    );
    validateSkillFiles([...old, ...validated], { installed: true });
    const result = [];
    for (const skill of validated) {
      const row = { ...skill, ...provenance, bundled: false, installedAt: Date.now() };
      await this.query(
        'INSERT INTO bot_skills(bot_id,name,json) VALUES ($1,$2,$3) ON CONFLICT(bot_id,name) DO UPDATE SET json=excluded.json',
        [botId, skill.name, row],
      );
      result.push(skillSummary(row));
    }
    return result;
  });
}
