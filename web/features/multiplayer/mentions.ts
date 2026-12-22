export type MentionBot = { id: string; name: string };
export type ActiveMention = { start: number; query: string };

export const MENTION_HREF = '#mention-';

/** The "@partial" token immediately before the caret, if the person is typing one. */
export function activeMention(text: string, caret: number): ActiveMention | null {
  const match = /(?:^|\s)@([^\s@]{0,40})$/.exec(text.slice(0, caret));
  if (!match) return null;
  return { start: caret - match[1].length - 1, query: match[1] };
}

export function mentionMatches<T extends MentionBot>(bots: readonly T[], query: string): T[] {
  const needle = query.toLocaleLowerCase();
  return bots.filter((bot) => bot.name.toLocaleLowerCase().replace(/\s+/gu, '').includes(needle));
}

export function insertMention(
  text: string,
  caret: number,
  active: ActiveMention,
  bot: MentionBot,
): { text: string; caret: number } {
  const token = `@${bot.name} `;
  return {
    text: text.slice(0, active.start) + token + text.slice(caret),
    caret: active.start + token.length,
  };
}

/** Match a complete token, so editing a name cannot silently keep addressing the old bot. */
function mentionIndex(text: string, bot: MentionBot): number {
  const token = `@${bot.name}`;
  for (let i = text.indexOf(token); i >= 0; i = text.indexOf(token, i + 1)) {
    if (i > 0 && !/\s/u.test(text[i - 1])) continue;
    if (/^(?:$|\s|[!?,;:)]|\.(?![\p{L}\p{N}]))/u.test(text.slice(i + token.length))) return i;
  }
  return -1;
}

/**
 * Only a bot the person explicitly chose from the menu receives the message,
 * and only while its token is still in the text.
 */
export function mentionedBotId(text: string, chosen: MentionBot | null): string | undefined {
  return chosen && mentionIndex(text, chosen) >= 0 ? chosen.id : undefined;
}

/** Turn the addressed bot's token into a link the renderer draws as a pill. */
export function mentionMarkdown(content: string, to: MentionBot | undefined): string {
  if (!to) return content;
  const token = `@${to.name}`,
    index = mentionIndex(content, to);
  if (index < 0) return content;
  const label = token.replace(/[[\]\\]/gu, (character) => `\\${character}`);
  return `${content.slice(0, index)}[${label}](${MENTION_HREF}${encodeURIComponent(to.id)})${content.slice(index + token.length)}`;
}
