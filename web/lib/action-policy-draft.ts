import {
  ACTION_CATEGORIES,
  type ActionCategory,
  type ActionPolicy,
  type ActionRule,
  type ReviewDecision,
} from '../../shared/contracts/action-review.ts';

export type CategoryDecisions = Record<ActionCategory, ReviewDecision>;

const strictness: Record<ReviewDecision, number> = { allow: 0, ask: 1, deny: 2 };

/** A rule without a tool or connection applies to its whole category. */
export const isCategoryRule = (rule: ActionRule) => !rule.tool && !rule.connectionId;

export const specificRules = (policy: ActionPolicy) => policy.rules.filter((rule) => !isCategoryRule(rule));

/** The decision a category gets for tools without their own rule: its strictest category-wide rule, or the policy default. */
export function categoryDecisions(policy: ActionPolicy): CategoryDecisions {
  const decide = (category: ActionCategory) =>
    policy.rules
      .filter((rule) => rule.category === category && isCategoryRule(rule))
      .reduce<ReviewDecision | null>(
        (current, rule) =>
          current === null || strictness[rule.decision] > strictness[current] ? rule.decision : current,
        null,
      ) ?? policy.defaultDecision;
  return {
    commands: decide('commands'),
    computer: decide('computer'),
    connectors: decide('connectors'),
    bot_setup: decide('bot_setup'),
    files: decide('files'),
    automation: decide('automation'),
    library: decide('library'),
  };
}

/**
 * Builds the policy to save. The server applies every matching rule and the strictest wins, so a
 * category-wide rule also overrides looser tool rules in that category. Unchanged categories keep
 * their original category-wide rules exactly; only changed categories get one explicit rule.
 */
export function buildActionPolicy(
  base: ActionPolicy,
  categories: CategoryDecisions,
  specific: ActionRule[],
): ActionPolicy {
  const original = categoryDecisions(base);
  const categoryRules = ACTION_CATEGORIES.flatMap((category) =>
    categories[category] === original[category]
      ? base.rules.filter((rule) => rule.category === category && isCategoryRule(rule))
      : [{ category, decision: categories[category] }],
  );
  return { version: base.version, defaultDecision: base.defaultDecision, rules: [...categoryRules, ...specific] };
}
