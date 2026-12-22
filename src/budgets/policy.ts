import { record } from '../../shared/contracts/validation.ts';
export type BudgetPolicy = {
  dailyLimitMicros: number;
  timeZone: string;
  enforced: boolean;
  rateVersion: string | null;
};
export type CostQuote = {
  rateVersion: string;
  enforced: boolean;
  maxCostMicros: number;
  maxDurationSeconds: number;
  validUntil: number;
};
export type BudgetReservation = {
  day: string;
  timeZone: string;
  amountMicros: number;
  rateVersion: string | null;
  expiresAt: number;
};
export type BudgetDecision = { day: string; timeZone: string; remainingMicros: number } & (
  | { allowed: false; reason: string }
  | { allowed: true; reservation: BudgetReservation }
);
// Trusted server policy only. Model arguments, routine prompts and browser
// requests must never supply cost quotes or claim that metering is enforced.
export const DEFAULT_UNATTENDED_POLICY: Readonly<BudgetPolicy> = Object.freeze({
  dailyLimitMicros: 5_000_000,
  timeZone: 'Europe/Paris',
  enforced: false,
  rateVersion: null,
});
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
function instant(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error('Explicit budget timestamp required');
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid budget timestamp');
  return date;
}
export function normalizeUnattendedPolicy(
  value: unknown = DEFAULT_UNATTENDED_POLICY,
): BudgetPolicy {
  const input = record(value);
  if (
    !input ||
    typeof input !== 'object' ||
    !positive(input.dailyLimitMicros) ||
    input.dailyLimitMicros > 1_000_000_000
  )
    throw new Error('Daily limit must be positive USD millionths, up to USD 1000');
  if (
    typeof input.timeZone !== 'string' ||
    input.timeZone.length > 100 ||
    /^[+-]/.test(input.timeZone)
  )
    throw new Error('Budget requires an IANA timezone');
  let timeZone;
  try {
    timeZone = new Intl.DateTimeFormat('en-US', { timeZone: input.timeZone }).resolvedOptions()
      .timeZone;
  } catch {
    throw new Error('Budget requires an IANA timezone');
  }
  if (typeof input.enforced !== 'boolean') throw new Error('Budget enforcement must be explicit');
  if (
    input.enforced &&
    (typeof input.rateVersion !== 'string' ||
      !input.rateVersion.trim() ||
      input.rateVersion.length > 120)
  )
    throw new Error('Enforced budget requires a trusted pricing version');
  return {
    dailyLimitMicros: input.dailyLimitMicros,
    timeZone,
    enforced: input.enforced,
    rateVersion: typeof input.rateVersion === 'string' ? input.rateVersion : null,
  };
}
export function budgetDay(now: number, timeZone: string) {
  const date = instant(now),
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}
/**
 * Admission policy, not a billing meter or database reservation. The caller must
 * calculate committedMicros and persist the returned reservation atomically with
 * occurrence/task insertion. Pending and uncertain reservations consume budget;
 * only a confirmed final charge may settle them. An unknown charge is not zero.
 * Quotes must bound model, Workflow, Sandbox and other billable work together,
 * with matching runtime ceilings. If that guarantee is unavailable, fail closed.
 */
export function unattendedBudgetDecision({
  policy = DEFAULT_UNATTENDED_POLICY,
  now,
  committedMicros,
  quote,
}: {
  policy?: BudgetPolicy;
  now: number;
  committedMicros: number;
  quote?: CostQuote | null;
}): BudgetDecision {
  const config = normalizeUnattendedPolicy(policy),
    day = budgetDay(now, config.timeZone);
  if (!Number.isSafeInteger(committedMicros) || committedMicros < 0)
    throw new Error('Committed spend must include nonnegative settled and reserved USD millionths');
  const remainingMicros = Math.max(0, config.dailyLimitMicros - committedMicros);
  const denied = (reason: string) => ({
    allowed: false as const,
    reason,
    day,
    timeZone: config.timeZone,
    remainingMicros,
  });
  if (!config.enforced) return denied('budget_not_ready');
  if (
    !quote ||
    quote.rateVersion !== config.rateVersion ||
    quote.enforced !== true ||
    !positive(quote.maxCostMicros) ||
    !positive(quote.maxDurationSeconds) ||
    quote.maxDurationSeconds > 1200 ||
    !Number.isFinite(quote.validUntil)
  )
    return denied('cost_bound_unavailable');
  const end = instant(now).getTime() + quote.maxDurationSeconds * 1000;
  if (quote.validUntil < end) return denied('cost_quote_expired');
  // No reservation is silently carried into an unreserved calendar day. A later
  // implementation may reserve both days atomically; until then, defer this run.
  if (budgetDay(end, config.timeZone) !== day) return denied('budget_day_boundary');
  if (quote.maxCostMicros > remainingMicros) return denied('daily_budget_exhausted');
  return {
    allowed: true as const,
    day,
    timeZone: config.timeZone,
    remainingMicros: remainingMicros - quote.maxCostMicros,
    reservation: {
      day,
      timeZone: config.timeZone,
      amountMicros: quote.maxCostMicros,
      rateVersion: config.rateVersion,
      expiresAt: end,
    },
  };
}
