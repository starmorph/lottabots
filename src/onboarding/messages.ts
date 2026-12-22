import type { OnboardingSnapshot, OnboardingStepId } from '../../shared/contracts/onboarding.ts';

/** Deterministic product guidance, without copying private activity contents. */
export function completionMessage(
  snapshot: OnboardingSnapshot,
  completed: OnboardingStepId[],
): string {
  const labels: Partial<Record<OnboardingStepId, string>> = {
    'personal-chat': 'had your first chat',
    'attach-file': 'received a reply using an attached file',
    'save-note': 'saved a preference',
    'create-bot': 'created and tested a bot',
    'public-comms': 'tried Public Comms',
    'company-chat':
      snapshot.steps.find((step) => step.id === 'company-chat')?.evidence?.kind ===
      'directory_visit'
        ? 'explored company bots'
        : 'had a shared bot conversation',
    participants: 'added someone to a conversation',
    'bot-collaboration': 'received a bot-to-bot result',
    connections: 'connected an app',
  };
  const finished = completed.map((id) => labels[id]).filter((label): label is string => !!label);
  const list =
    finished.length < 2
      ? finished[0]
      : `${finished.slice(0, -1).join(', ')} and ${finished.at(-1)}`;
  const next = snapshot.steps.find((step) => step.id === snapshot.currentStepId && step.available);
  const companion = (templateId: string, fallback: string) =>
    snapshot.companions.find((bot) => bot.templateId === templateId)?.name ?? fallback;
  const actions: Record<OnboardingStepId, string> = {
    'meet-bots': 'Open Getting started to meet your starter bots and see what each one does.',
    controls:
      'Open bot settings from Getting started and look through model, tools, and Access & collaboration. No changes are needed.',
    connections:
      'Connect Slack, GitHub or Notion from Getting started so your bots can use them. This step is optional; skip it and connect later from Connections.',

    'personal-chat': `Open ${companion('personal', 'Personal')} and send “Explain LottaBots in three short bullets.”`,
    'attach-file': `Open ${companion('personal', 'Personal')}, attach a small non-sensitive file, and ask “Summarize the attached file in three bullets.”`,
    'save-note': `In ${companion('personal', 'Personal')}, send “Remember that I prefer concise answers with a concrete example.”`,
    'create-bot':
      snapshot.steps.find((step) => step.id === 'create-bot')?.evidence?.kind === 'bot_created'
        ? 'Open the new bot from Getting started and send “Changes: added search, fixed duplicate notifications, improved upload errors.”'
        : `Open ${companion('bot-builder', 'Bot builder')} and ask it to create a private Release notes bot, then try a message in the new bot.`,
    'public-comms': `Open ${companion('public-comms', 'Public Comms')} and ask it to review a short sample announcement.`,
    'company-chat':
      'Open Explore company bots to browse the available bots and their owners. Starting a conversation is optional.',
    participants:
      'Open a shared conversation you started and choose Conversation details → Manage participants to add a coworker.',
    'bot-collaboration':
      'In a personal bot, explicitly ask for help from a company bot. Edit the prepared message and choose Send when ready.',
  };
  return `You’ve ${list}. ${next ? `Next: ${actions[next.id]}` : 'You’ve completed the available exercises. Open Getting started to explore settings and connections whenever useful.'}`;
}
