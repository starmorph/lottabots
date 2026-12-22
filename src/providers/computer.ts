import type { ComputerAction as NativeAction } from 'openai/resources/responses/responses';
import type { ComputerCallInput } from 'openai/helpers/computer';
import type { AgentOptions, ToolUseBlock } from '../../shared/contracts/model.ts';
import type { ComputerAction } from '../session.ts';
import { ComputerToolset } from 'openai';
import { validateAction } from '../session.ts';

const keyNames: Record<string, string> = {
  CTRL: 'ctrl',
  CONTROL: 'ctrl',
  ALT: 'alt',
  SHIFT: 'shift',
  META: 'super',
  SUPER: 'super',
  CMD: 'super',
  ENTER: 'Return',
  RETURN: 'Return',
  ESC: 'Escape',
  ESCAPE: 'Escape',
  BACKSPACE: 'BackSpace',
  TAB: 'Tab',
  SPACE: 'space',
  ARROWUP: 'Up',
  ARROWDOWN: 'Down',
  ARROWLEFT: 'Left',
  ARROWRIGHT: 'Right',
  UP: 'Up',
  DOWN: 'Down',
  LEFT: 'Left',
  RIGHT: 'Right',
  DELETE: 'Delete',
  HOME: 'Home',
  END: 'End',
  PAGEUP: 'Prior',
  PAGEDOWN: 'Next',
  INSERT: 'Insert',
  '-': 'minus',
  '+': 'plus',
  '=': 'equal',
  '.': 'period',
  ',': 'comma',
  '/': 'slash',
};

export function desktopActions(input: NativeAction) {
  if (input.type !== 'keypress' && 'keys' in input && input.keys?.length)
    throw new Error('Held modifier keys are not supported by this desktop bridge.');
  const coordinate: [number, number] = ['x' in input ? input.x : NaN, 'y' in input ? input.y : NaN];
  let actions: ComputerAction[];
  switch (input.type) {
    case 'click': {
      const action = (
        { left: 'left_click', right: 'right_click', wheel: 'middle_click' } as Record<
          string,
          string
        >
      )[input.button];
      if (!action) throw new Error('Unsupported mouse button.');
      actions = [{ action, coordinate }];
      break;
    }
    case 'double_click':
      actions = [{ action: 'double_click', coordinate }];
      break;
    case 'move':
      actions = [{ action: 'mouse_move', coordinate }];
      break;
    case 'drag':
      // The current bridge holds the button along one straight segment only.
      if (input.path?.length !== 2)
        throw new Error('Only a two-point drag is supported by this desktop bridge.');
      actions = [
        { action: 'mouse_move', coordinate: [input.path[0].x, input.path[0].y] },
        { action: 'left_click_drag', coordinate: [input.path[1].x, input.path[1].y] },
      ];
      break;
    case 'keypress': {
      if (!input.keys?.length || input.keys.length > 6) throw new Error('Invalid keyboard chord.');
      const keys = input.keys.map((key) => {
        const mapped = keyNames[key.toUpperCase()];
        if (mapped) return mapped;
        // Model key names are uppercase labels, not shifted X11 keysyms.
        // Preserve Shift only when explicitly requested in the chord.
        if (/^[a-z0-9]$/i.test(key)) return key.toLowerCase();
        if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(key)) return key.toUpperCase();
        throw new Error('Unsupported keyboard key.');
      });
      actions = [{ action: 'key', text: keys.join('+') }];
      break;
    }
    case 'scroll':
      // X11 bridge uses wheel detents. Approximate each 100 px with one detent,
      // then the model observes the actual viewport before its next turn.
      if (
        ![input.scroll_x, input.scroll_y].every(
          (n) => Number.isSafeInteger(n) && Math.abs(n) <= 2000,
        )
      )
        throw new Error('Scroll exceeds the desktop action limit.');
      actions = [];
      for (const [amount, positive, negative] of [
        [input.scroll_y, 'down', 'up'],
        [input.scroll_x, 'right', 'left'],
      ] as const) {
        let remaining = Math.ceil(Math.abs(amount) / 100);
        while (remaining) {
          const count = Math.min(10, remaining);
          remaining -= count;
          actions.push({
            action: 'scroll',
            coordinate,
            scroll_direction: amount > 0 ? positive : negative,
            scroll_amount: count,
          });
        }
      }
      // Validate coordinates even on a zero-distance scroll.
      validateAction({ action: 'mouse_move', coordinate });
      break;
    case 'type':
      actions = [{ action: 'type', text: input.text }];
      break;
    case 'wait':
      actions = [{ action: 'wait', duration: 1 }];
      break;
    case 'screenshot':
      actions = [{ action: 'screenshot' }];
      break;
    default:
      throw new Error('Unsupported computer action.');
  }
  return actions.map(validateAction);
}

export async function executeOpenAIComputer({
  call,
  action,
  getState,
  epoch,
}: {
  call: ToolUseBlock;
  action: AgentOptions['action'];
  getState: AgentOptions['getState'];
  epoch?: number;
}) {
  const native = {
    ...call.input,
    type: 'computer_call',
    id: call.id,
    call_id: call.id,
    status: 'completed',
  } as ComputerCallInput;
  const inputs = native.actions || (native.action ? [native.action] : []);
  if (!inputs.length || inputs.length > 25)
    throw new Error('Computer action batch exceeds the task limit.');
  if (native.pending_safety_checks?.length)
    throw new Error(
      'The computer action requires review. Take control of the desktop before continuing.',
    );
  // Validate the complete batch before the first side effect.
  ComputerToolset.validate(native);
  for (const input of inputs) desktopActions(input);
  const check = async () => {
    const current = await getState();
    if (current.stopped || current.mode !== 'agent' || current.epoch !== epoch)
      throw new Error('Computer control changed. No further agent input was sent.');
    return true;
  };
  const dispatch = async (input: NativeAction) => {
    for (const translated of desktopActions(input)) {
      await check();
      const result = await action(translated, epoch);
      if (result?.error) throw new Error('Desktop action blocked.');
    }
  };
  const toolset = new ComputerToolset({
    click: dispatch,
    double_click: dispatch,
    drag: dispatch,
    keypress: dispatch,
    move: dispatch,
    scroll: dispatch,
    type: dispatch,
    wait: dispatch,
    screenshot: async () => {
      await check();
      const frame = await action({ action: 'screenshot' }, epoch);
      if (typeof frame.jpeg !== 'string' || !frame.jpeg)
        throw new Error('Desktop screenshot unavailable.');
      return {
        type: 'computer_screenshot',
        image_url: `data:image/jpeg;base64,${frame.jpeg}`,
        detail: 'original',
      };
    },
  });
  try {
    const observation = await toolset.execute(native, { beforeAction: check });
    if (!observation.output.image_url) throw new Error('Screenshot URL missing');
    return { jpeg: observation.output.image_url.slice('data:image/jpeg;base64,'.length) };
  } catch {
    // A partial batch has an uncertain outcome. End the task instead of letting
    // the model repeat it under another call ID. No driver/SDK error is logged.
    throw new Error(
      'Computer action stopped or failed. Inspect the desktop before starting another task; actions were not retried.',
    );
  } finally {
    toolset.close();
  }
}
