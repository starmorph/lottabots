import { useState } from 'react';
import { ArrowUpRight, ChevronDown, Search, X } from 'lucide-react';
import type { Skill } from '../lib/api';
import { SkillUpload } from './skill-upload';
import './bot-skills.css';

function skillLabel(skill: Skill) {
  const name = skill.bundled ? skill.name.replace(/^render-/, '') : skill.name;
  const acronyms: Record<string, string> = {
    cli: 'CLI',
    mcp: 'MCP',
    api: 'API',
    env: 'Environment',
    vars: 'variables',
    keyvalue: 'Key Value',
  };
  return name
    .split(/[-_]+/)
    .map(
      (word, index) =>
        acronyms[word] || (index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word),
    )
    .join(' ');
}
export function BotSkills({
  botId,
  skills,
  onUse,
}: {
  botId: string;
  skills: Skill[];
  onUse: (name: string) => void;
}) {
  const [search, setSearch] = useState(''),
    term = search.trim().toLowerCase();
  const filtered = skills.filter((skill) =>
    `${skill.name} ${skillLabel(skill)} ${skill.description}`.toLowerCase().includes(term),
  );
  return (
    <section className="bot-skills" aria-label="Bot skills">
      <div className="skills-search">
        <Search size={14} aria-hidden="true" />
        <input
          aria-label="Search skills"
          placeholder={`Search ${skills.length} skills…`}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {search && (
          <button type="button" aria-label="Clear skill search" onClick={() => setSearch('')}>
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      <p className="skills-hint">Choose a skill to add it to your message.</p>
      <SkillUpload botId={botId} skills={skills} />
      {!skills.length ? (
        <p className="skills-empty">
          No skills installed. Upload one above, or ask your bot to install one from a repository.
        </p>
      ) : !filtered.length ? (
        <p className="skills-empty" role="status">
          No skills match “{search}”.
        </p>
      ) : (
        <>
          {[false, true].map((bundled) => {
            const group = filtered.filter((skill) => skill.bundled === bundled);
            return (
              group.length > 0 && (
                <div className="skills-group" key={String(bundled)}>
                  <h3>
                    {bundled ? 'Included with Render' : 'Installed'}
                    <span>{group.length}</span>
                  </h3>
                  <div className="skills-list">
                    {group.map((skill) => (
                      <details className="skill-row" key={skill.name}>
                        <summary>
                          <span>{skillLabel(skill)}</span>
                          <ChevronDown size={14} aria-hidden="true" />
                        </summary>
                        <div className="skill-body">
                          <p>{skill.description || 'No description provided.'}</p>
                          <button
                            type="button"
                            className="skill-use"
                            onClick={() => onUse(skill.name)}
                          >
                            Use in chat
                            <ArrowUpRight size={13} aria-hidden="true" />
                          </button>
                          <div className="skill-source">
                            <span>{skill.name}</span>
                            {skill.source && <span>{skill.source}</span>}
                          </div>
                        </div>
                      </details>
                    ))}
                  </div>
                </div>
              )
            );
          })}
        </>
      )}
    </section>
  );
}
