import { buildSystemPrompt } from '../agent/prompt.ts';
import { availableTools } from '../agent/tools.ts';
import { record } from '../../shared/contracts/validation.ts';
import type { CredentialOptions, Credentials } from './workload-identity.ts';
import type { MediaBlock, TranscriptMessage } from '../../shared/contracts/model.ts';
type ProtocolAttempt = {
  httpStatus: number;
  requestedStream: boolean;
  contentType: 'event-stream' | 'json' | 'other';
  streamEvents?: string[];
  responseStatus?: string;
  failure?: ReturnType<typeof modelErrorDetails>;
  inputTypes: unknown[];
  validationMessage?: string;
  outputItems?: { type: unknown; encrypted: boolean }[];
  replay?: unknown;
};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
import sharp from 'sharp';
import { createModelClient } from './model.ts';
import { readJson } from '../connections/http.ts';
import { modelErrorDetails } from '../../shared/contracts/model-error.ts';

// Fixed synthetic fixture only. No user content, Sandbox, tool executor or retry.
export async function diagnoseComputerProtocol({
  env = process.env,
  credentials,
  fetch: request = globalThis.fetch,
}: CredentialOptions & { credentials?: Credentials } = {}) {
  if (env.MODEL_PROVIDER !== 'openai') throw Error('This diagnostic requires OpenAI');
  const screenshot = (
    await sharp({ create: { width: 1280, height: 800, channels: 3, background: '#ffffff' } })
      .jpeg()
      .toBuffer()
  ).toString('base64');
  const image: MediaBlock = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/jpeg', data: screenshot },
  };
  const attempts: ProtocolAttempt[] = [];
  const model = createModelClient({
    env,
    credentials,
    fetch: async (url, init) => {
      // Credential exchange also uses this transport. Never inspect its payload.
      if (
        new URL(typeof url === 'string' || url instanceof URL ? url : url.url).pathname !==
        '/v1/responses'
      )
        return request(url, init);
      if (typeof init?.body !== 'string') throw new Error('Diagnostic request body missing');
      const body = record(JSON.parse(init.body)),
        result = await request(url, init);
      const report: ProtocolAttempt = {
        httpStatus: result.status,
        requestedStream: body.stream === true,
        contentType: result.headers.get('content-type')?.includes('text/event-stream')
          ? 'event-stream'
          : result.headers.get('content-type')?.includes('application/json')
            ? 'json'
            : 'other',
        inputTypes: array(body.input).map((item) => record(item).type || record(item).role),
      };
      if (!result.ok) {
        const error = await readJson(result.clone(), { maxBytes: 16384 }).catch(() => null);
        Object.assign(report, modelErrorDetails(error));
        // This probe sends only a fixed synthetic fixture. Capture its validation
        // prose after removing credentials and echoed values; never used for chats.
        if (result.status === 400 && typeof record(record(error).error).message === 'string') {
          let message = String(record(record(error).error).message);
          for (const value of new Headers(init.headers).values()) {
            message = message.replaceAll(value, '[credential]');
            if (value.startsWith('Bearer '))
              message = message.replaceAll(value.slice(7), '[credential]');
          }
          report.validationMessage = message
            .replace(/data:[^\s'"]+/g, '[image]')
            .replace(/(['"])(.*?)\1/g, (_all: string, _quote: string, value: string) =>
              [
                'computer_call',
                'computer_call_output',
                'reasoning',
                'message',
                'input',
                'output',
                'actions',
                'action',
                'detail',
                'original',
              ].includes(value)
                ? value
                : '[value]',
            )
            .replace(/\b(?:sk-[\w-]+|eyJ[\w.-]+)\b/g, '[credential]')
            .slice(0, 700);
        }
      } else {
        const wire = await result.clone().text();
        report.streamEvents = [];
        const observe = (value: unknown) => {
          const event = record(value);
          const response = record(event.response ?? event);
          if (
            typeof response.status === 'string' &&
            ['completed', 'failed', 'incomplete', 'in_progress', 'queued'].includes(response.status)
          )
            report.responseStatus = response.status;
          const known = [
            'response.created',
            'response.in_progress',
            'response.completed',
            'response.failed',
            'response.incomplete',
            'error',
            'response.output_item.added',
            'response.output_text.delta',
            'response.function_call_arguments.delta',
          ];
          const type =
            typeof event.type === 'string' && known.includes(event.type) ? event.type : 'other';
          if (report.streamEvents!.length < 40 && !report.streamEvents!.includes(type))
            report.streamEvents!.push(type);
          if (response.error || event.type === 'error')
            report.failure = modelErrorDetails(response.error ?? event);
        };
        if (report.contentType === 'json') {
          try {
            observe(JSON.parse(wire));
          } catch {
            /* Invalid JSON remains a model failure. */
          }
        }
        for (const line of wire.split('\n'))
          if (line.startsWith('data: ')) {
            let event: Record<string, unknown>;
            try {
              event = record(JSON.parse(line.slice(6)));
            } catch {
              continue;
            }
            observe(event);
            if (event.type === 'response.completed')
              report.outputItems = array(record(event.response).output).map((item) => ({
                type: record(item).type,
                encrypted: !!record(item).encrypted_content,
              }));
          }
      }
      attempts.push(report);
      return result;
    },
  });
  const tools = [
    { name: 'computer', type: 'provider_computer', display_width_px: 1280, display_height_px: 800 },
  ];
  const messages: TranscriptMessage[] = [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'This is an isolated protocol test. Request exactly one computer screenshot. Do not click, type, navigate, or use other actions.',
        },
        image,
      ],
    },
  ];
  try {
    let answer = await model({ messages, tools, system: 'Request a computer screenshot first.' });
    attempts[0].replay = (answer.modelMessages ?? []).map((message) => ({
      role: message.role,
      thinking: message.thinking?.map((part) => ({
        type: record(part).type,
        signature: !!part.signature,
      })),
      toolCalls: message.toolCalls?.map((call) => call.function.name),
    }));
    for (let turn = 0; turn < 2; turn++) {
      const calls = answer.content.filter((part) => part.type === 'tool_use');
      if (calls.length !== 1 || calls[0].name !== 'computer')
        return { ok: false, stage: 'fixture_not_requested', attempts };
      messages.push(
        { role: 'assistant', content: answer.content, modelMessages: answer.modelMessages },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: calls[0].id,
              preserveImage: true,
              content: [image],
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                turn === 0
                  ? 'For the protocol test, request one more screenshot.'
                  : 'The protocol test is complete. Reply with Done.',
            },
            image,
          ],
        },
      );
      answer = await model({
        messages,
        tools,
        system:
          turn === 0
            ? 'Request another computer screenshot only.'
            : 'Reply with Done. Do not request further actions.',
      });
    }
    return { ok: true, stage: 'computer_roundtrip', attempts };
  } catch {
    return {
      ok: false,
      stage: attempts.length > 1 ? 'computer_result' : 'initial_request',
      attempts,
    };
  }
}

// A single synthetic model turn. Only the local computer tool is advertised,
// and no requested action is executed or returned to the caller.
export async function diagnoseDesktopInput(options: CredentialOptions = {}) {
  const state = {
    enabledTools: ['computer'],
    desktop: { status: 'ready', stopped: false },
  };
  const url = 'https://example.com/';
  const model = createModelClient({
    ...options,
    selection: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
  });
  const result = await model({
    system: buildSystemPrompt(state),
    tools: availableTools(state).filter((tool) => tool.name === 'computer'),
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Chromium is open with the empty address bar already focused. Use the computer keyboard to navigate to ${url} in one batch, then observe the screen.`,
          },
        ],
      },
    ],
    maxOutputTokens: 1024,
  });
  const actions = result.content
    .filter((block) => block.type === 'tool_use')
    .map((call) => call.input);
  const input = actions.filter((a) => a.action !== 'wait' && a.action !== 'screenshot');
  const pastedUrl = input[0]?.action === 'type' && input[0].text === url;
  const explicitReturn =
    input[1]?.action === 'key' &&
    typeof input[1].text === 'string' &&
    /^(enter|return)$/i.test(input[1].text);
  return { ok: pastedUrl && explicitReturn && input.length === 2, pastedUrl, explicitReturn };
}
