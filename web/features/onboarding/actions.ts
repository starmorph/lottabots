import type {
  OnboardingSnapshot,
  OnboardingStep,
  OnboardingStepId,
} from '../../../shared/contracts/onboarding.ts';

export type OnboardingAction = {
  stepId: OnboardingStepId;
  onboardingBotId: string;
  botId?: string;
  prompt?: string;
} & (
  | { kind: 'sample-file'; file: { name: string; content: string; mime: string } }
  | { kind: 'bot' | 'directory' | 'participants' | 'settings' }
  /** A setup target opens that app's setup in Connections instead of the app list. */
  | {
      kind: 'connections';
      setupTarget?: { pluginId: string; definitionId: string; connectionId?: string };
    }
);
export const PERSONAL_FIRST_PROMPT = "Explain LottaBots in three short bullets.";
export const SAMPLE_FILE_PROMPT = 'Summarize the attached sample guide in three short bullets.';
export const SAMPLE_FILE_CONTENT =
  '# A small release update\n\nThe team added search, fixed duplicate notifications, and improved upload errors.\n\nNext: try search with a real question, check that a notification appears only once, and confirm failed uploads explain what to do next.\n';
export const SAMPLE_POSTS_PROMPT =
  'Review the two draft posts in the attached sample-posts.md. Rewrite each for clarity, keep only the supplied facts, and explain your edits. These are fictional practice posts; do not publish anything.';
export const SAMPLE_POSTS_FILE = {
  name: 'sample-posts.md',
  mime: 'text/markdown',
  content: `# Practice posts

These fictional drafts are for a writing exercise, not real product announcements.

## Facts you may use
- Search was added.
- Duplicate notifications were fixed.
- Failed uploads now explain what to do next.

## Draft 1: Product update
Big news!!! We have made a bunch of improvements that we think everyone will love. Search is now here, notifications should not show up twice anymore, and when an upload fails the error tells you what you can do next. Check it out!

## Draft 2: Team announcement
Just wanted to let everyone know that we have been working on making things better. In terms of what changed, there is search, a fix for duplicate notifications, and clearer upload error messages. Please take a look when you get a chance.
`,
};
export const ONBOARDING_LABELS: Record<
  OnboardingStepId,
  { title: string; description: string; button: string }
> = {
  'meet-bots': {
    title: 'Meet your starter bots',
    description:
      'Personal helps day to day, Bot builder creates bots, and Public Comms refines your writing. Each has its own conversation.',
    button: 'Open Personal',
  },
  'personal-chat': {
    title: 'Try a conversation',
    description:
      'Send the prepared question to Personal. Read the reply, then try a follow-up in the same chat.',
    button: 'Open Personal',
  },
  'attach-file': {
    title: 'Work with a file',
    description:
      'Attach a small sample guide to Personal, then send the prepared message. Progress updates after the reply.',
    button: 'Attach sample file',
  },
  'save-note': {
    title: 'Save a preference',
    description: 'Ask Personal to remember a useful preference. Saved notes stay with that bot.',
    button: 'Open Personal',
  },
  'create-bot': {
    title: 'Create your own bot',
    description: 'Ask Bot builder to create a Release notes bot, then try it.',
    button: 'Open Bot builder',
  },
  'public-comms': {
    title: 'Try a writing review',
    description:
      'Attach two sample posts and ask Public Comms to review them. Nothing is published or sent to anyone.',
    button: 'Open Public Comms',
  },
  'company-chat': {
    title: 'Explore company bots',
    description:
      'Open the company directory to complete this step. Browse the bots and their owners; starting a conversation is optional.',
    button: 'Explore company bots',
  },
  participants: {
    title: 'Bring a coworker into a conversation',
    description:
      'Open a shared conversation you manage, then use its details to add a coworker. They will see its earlier messages and files.',
    button: 'Open shared conversation',
  },
  'bot-collaboration': {
    title: 'Ask another bot for help',
    description:
      'Choose a company bot, then use Ask through my bot. Review the message and files before sending; the owner approves the work.',
    button: 'Explore company bots',
  },
  controls: {
    title: 'Find your bot’s controls',
    description:
      'Look through model, tools, and Access & collaboration settings. Change only what you need.',
    button: 'Open bot settings',
  },
  connections: {
    title: 'Connect your apps',
    description:
      'Connect the apps you use so your bots can work with them. Optional: skip it and connect later from Connections.',
    button: 'All connections',
  },
};

export function onboardingAction(
  snapshot: OnboardingSnapshot,
  step: OnboardingStep,
): OnboardingAction | null {
  if (!step.available) return null;
  const companion = (templateId: string) =>
    snapshot.companions.find((item) => item.templateId === templateId)?.botId;
  const base = { stepId: step.id, onboardingBotId: snapshot.botId };
  switch (step.id) {
    case 'meet-bots':
    case 'personal-chat':
      return companion('personal')
        ? { ...base, kind: 'bot', botId: companion('personal'), prompt: PERSONAL_FIRST_PROMPT }
        : null;
    case 'attach-file':
      return companion('personal')
        ? {
            ...base,
            kind: 'sample-file',
            botId: companion('personal'),
            prompt: SAMPLE_FILE_PROMPT,
            file: {
              name: 'sample-release-guide.md',
              mime: 'text/markdown',
              content: SAMPLE_FILE_CONTENT,
            },
          }
        : null;
    case 'save-note':
      return companion('personal')
        ? {
            ...base,
            kind: 'bot',
            botId: companion('personal'),
            prompt:
              'Remember this preference for future chats: start with a concise answer, and expand when I ask.',
          }
        : null;
    case 'create-bot': {
      const createdId = step.evidence?.botId;
      if (createdId && createdId !== companion('bot-builder'))
        return {
          ...base,
          kind: 'bot',
          botId: createdId,
          prompt:
            'Write release notes for this sample update: we added search, fixed duplicate notifications, and improved upload errors. Use only these facts.',
        };
      return companion('bot-builder')
        ? {
            ...base,
            kind: 'bot',
            botId: companion('bot-builder'),
            prompt:
              'Create a private bot named Release notes that turns a short list of product changes into concise release notes. Keep optional tools off. Give it instructions to use only supplied facts and never publish or send the result.',
          }
        : null;
    }
    case 'public-comms':
      return companion('public-comms')
        ? {
            ...base,
            kind: 'sample-file',
            botId: companion('public-comms'),
            prompt: SAMPLE_POSTS_PROMPT,
            file: SAMPLE_POSTS_FILE,
          }
        : null;
    case 'company-chat':
    case 'bot-collaboration':
      return { ...base, kind: 'directory' };
    case 'participants':
      return { ...base, kind: 'participants' };
    case 'controls':
      return { ...base, kind: 'settings', botId: companion('personal') ?? snapshot.botId };
    case 'connections':
      return { ...base, kind: 'connections' };
  }
}
