import type { BotGrant, ConnectionTool } from './contracts.ts'

export type AppAccessLevel = 'none' | 'read' | 'write'

export function appAccessGrant(botId: string, tools: readonly ConnectionTool[], level: AppAccessLevel): BotGrant {
  return {
    botId,
    tools: tools.filter(tool => level === 'write' || (level === 'read' && tool.effect === 'read')).map(tool => tool.name),
    allowWrites: level === 'write' && tools.some(tool => tool.effect === 'write'),
  }
}

export function appAccessState(grant: BotGrant, tools: readonly ConnectionTool[]): AppAccessLevel | 'custom' {
  if (!grant.tools.length) return 'none'
  for (const level of ['read', 'write'] as const) {
    const expected = appAccessGrant(grant.botId, tools, level)
    if (grant.allowWrites === expected.allowWrites && grant.tools.length === expected.tools.length &&
      expected.tools.every(name => grant.tools.includes(name))) return level
  }
  return 'custom'
}
