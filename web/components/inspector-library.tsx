import { ChevronDown, WandSparkles } from 'lucide-react';
import type { Bot } from '../lib/api';
import { BotSecrets } from './bot-secrets';
import { BotNotes } from './bot-notes';
import { BotSkills } from './bot-skills';

export function InspectorBotResources({
  bot,
  onUseSkill,
}: {
  bot: Bot;
  onUseSkill: (name: string) => void;
}) {
  return (
    <div className="inspector-library">
      <BotNotes key={`notes-${bot.id}`} bot={bot} />
      <BotSecrets key={`secrets-${bot.id}`} bot={bot} />
      <details className="inspector-skills" key={`skills-section-${bot.id}`}>
        <summary className="inspector-library-heading">
          <h3>
            <WandSparkles size={14} aria-hidden="true" />
            Skills <span>{bot.skills?.length ?? 0}</span>
          </h3>
          <ChevronDown className="skills-disclosure" size={14} aria-hidden="true" />
        </summary>
        <BotSkills
          key={`skills-${bot.id}`}
          botId={bot.id}
          skills={bot.skills || []}
          onUse={onUseSkill}
        />
      </details>
    </div>
  );
}
