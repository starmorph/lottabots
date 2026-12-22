import { record, isInteger } from '../shared/contracts/validation.ts';
export type ComputerAction = {
  action: string;
  coordinate?: [number, number];
  text?: string;
  scroll_direction?: string;
  scroll_amount?: number;
  duration?: number;
};
export type CommandResult = {
  error?: string;
  jpeg?: string;
  text?: string;
  x?: number;
  y?: number;
};
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const WIDTH = 1280,
  HEIGHT = 800;
export const secret = () => randomBytes(32).toString('hex');
export function equal(a: unknown, b: unknown) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export function validateAction(value: unknown): ComputerAction {
  const input = record(value);
  if (!input || typeof input !== 'object') throw new Error('Action required');
  const allowed = [
    'screenshot',
    'left_click',
    'right_click',
    'middle_click',
    'double_click',
    'triple_click',
    'mouse_move',
    'left_click_drag',
    'type',
    'key',
    'scroll',
    'wait',
    'cursor_position',
  ];
  if (typeof input.action !== 'string' || !allowed.includes(input.action))
    throw new Error('Unsupported computer action');
  const action: ComputerAction = { action: input.action };
  if (input.coordinate !== undefined) {
    if (
      !Array.isArray(input.coordinate) ||
      input.coordinate.length !== 2 ||
      !input.coordinate.every(Number.isInteger) ||
      input.coordinate[0] < 0 ||
      input.coordinate[0] >= WIDTH ||
      input.coordinate[1] < 0 ||
      input.coordinate[1] >= HEIGHT
    )
      throw new Error('Coordinates outside desktop');
    action.coordinate = input.coordinate as [number, number];
  }
  if (['mouse_move', 'left_click_drag'].includes(action.action) && !action.coordinate)
    throw new Error('Coordinates required');
  if (['type', 'key'].includes(action.action)) {
    if (typeof input.text !== 'string' || input.text.length > 8000 || input.text.includes('\0'))
      throw new Error('Invalid text');
    // X11 calls the Enter key Return. Only translate explicit key tokens.
    const text =
      action.action === 'key' ? input.text.replace(/\b(?:enter|return)\b/gi, 'Return') : input.text;
    if (action.action === 'key' && !/^[a-zA-Z0-9_+ ]{1,100}$/.test(text))
      throw new Error('Invalid key combination');
    action.text = text;
  }
  if (action.action === 'scroll') {
    if (
      typeof input.scroll_direction !== 'string' ||
      !['up', 'down', 'left', 'right'].includes(input.scroll_direction) ||
      !isInteger(input.scroll_amount) ||
      input.scroll_amount < 1 ||
      input.scroll_amount > 10
    )
      throw new Error('Invalid scroll');
    action.scroll_direction = input.scroll_direction;
    action.scroll_amount = input.scroll_amount;
  }
  if (action.action === 'wait')
    action.duration = Math.min(3, Math.max(0.1, Number(input.duration) || 1));
  return action;
}

export class Session {
  declare id: string;
  declare token: string;
  declare status: string;
  declare mode: string;
  declare epoch: number;
  declare createdAt: number;
  declare expiresAt: number;
  declare events: { id: string; time: number; kind: string; text: string }[];
  declare queue: { id: string; action: ComputerAction; epoch: number }[];
  declare pending: Map<
    string,
    {
      resolve: (value: CommandResult) => void;
      reject: (error: Error) => void;
      delivered: boolean;
      actor: string;
    }
  >;
  declare listeners: Set<(state: ReturnType<Session['public']>) => void>;
  declare commandWaiter: (() => void) | null;
  declare frame: Buffer | null;
  declare frameAt: number;
  declare frameVersion: number;
  declare computerRequested: boolean;
  declare workspaceReady: boolean;
  declare skillBusy: { taskId: string; callId: string } | null;
  declare workerClaim: string | null;
  declare agentClaim: string | null;
  declare agentBusy: boolean;
  declare stopped: boolean;
  declare sandboxId: string | null;
  declare vncReady?: boolean;
  declare agentConfigured?: boolean;
  declare manualDraining?: boolean;
  declare manualActive?: boolean;
  declare botId: string;
  declare activeTaskId?: string | null;
  declare createdForTaskId?: string;
  declare desktopRunId?: string;
  declare projectDriveId?: string;
  declare workspaceClaimed?: boolean;
  declare cleanupConfirmed?: boolean;
  declare startAuthorization?: {
    attemptId?: string;
    executionId?: string;
    capability?: string;
    purpose?: 'agent';
  };
  declare restoreSourceSandboxId?: string;

  constructor(seconds = 1800) {
    this.id = randomUUID();
    this.token = secret();
    this.status = 'starting';
    this.mode = 'human';
    this.epoch = 0;
    this.createdAt = Date.now();
    this.expiresAt = Date.now() + seconds * 1000;
    this.events = [];
    this.queue = [];
    this.pending = new Map();
    this.listeners = new Set();
    this.commandWaiter = null;
    this.frame = null;
    this.frameAt = 0;
    this.frameVersion = 0;
    this.computerRequested = true;
    this.workspaceReady = false;
    this.skillBusy = null;
    this.workerClaim = null;
    this.agentClaim = null;
    this.agentBusy = false;
    this.stopped = false;
    this.sandboxId = null;
  }
  get blockingCommandTaskId(): string | undefined {
    if (
      !this.sandboxId ||
      this.activeTaskId ||
      this.pending.size ||
      this.manualActive ||
      this.manualDraining ||
      (this.status === 'stopped' && this.cleanupConfirmed)
    )
      return;
    return this.skillBusy?.taskId;
  }
  public() {
    return {
      id: this.id,
      status: this.status,
      mode: this.mode,
      epoch: this.epoch,
      createdAt: this.createdAt,
      expiresAt: this.expiresAt,
      sandboxId: this.sandboxId,
      frameAt: this.frameAt,
      frameVersion: this.frameVersion,
      vncReady: !!this.vncReady,
      agentBusy: this.agentBusy,
      agentConfigured: this.agentConfigured,
      events: this.events,
      draining:
        !!this.manualDraining ||
        [...this.pending.values()].some((p) => p.delivered && p.actor === 'agent'),
      width: WIDTH,
      height: HEIGHT,
    };
  }
  emit() {
    for (const listener of this.listeners) listener(this.public());
  }
  event(kind: string, text: unknown) {
    this.events.push({
      id: randomUUID(),
      time: Date.now(),
      kind,
      text: String(text).slice(0, 2000),
    });
    this.events = this.events.slice(-120);
    this.emit();
  }
  control(mode: string) {
    if (!['human', 'agent'].includes(mode) || this.stopped) throw new Error('Session unavailable');
    this.mode = mode;
    this.epoch++;
    for (const p of this.pending.values())
      if (!p.delivered) p.reject(new Error('Control changed; action cancelled'));
    this.queue = [];
    this.event('control', mode === 'human' ? 'You have control.' : 'Agent control enabled.');
  }
  command(input: unknown, actor: string, epoch?: number) {
    if (this.stopped || this.status !== 'ready') throw new Error('Desktop is not ready');
    if (actor !== this.mode || (actor === 'agent' && epoch !== this.epoch))
      throw new Error('Control changed; observe the screen again');
    if (this.manualDraining || (actor === 'agent' && this.manualActive))
      throw new Error('Manual desktop input is still draining');
    if (this.pending.size >= 1) throw new Error('An action is still in flight');
    const action = validateAction(input),
      id = randomUUID();
    return new Promise<CommandResult>((resolve, reject) => {
      const finish = <T>(fn: (value: T) => void, value: T) => {
        clearTimeout(timer);
        this.pending.delete(id);
        this.queue = this.queue.filter((c) => c.id !== id);
        this.emit();
        fn(value);
      };
      const timer = setTimeout(() => {
        this.mode = 'human';
        this.epoch++;
        this.event(
          'error',
          'Action outcome unknown. Agent paused; inspect the desktop before continuing.',
        );
        finish(reject, new Error('Action timed out; do not retry automatically'));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => finish(resolve, v),
        reject: (e) => finish(reject, e),
        delivered: false,
        actor,
      });
      this.queue.push({ id, action, epoch: this.epoch });
      this.commandWaiter?.();
    });
  }
  next() {
    if (this.stopped) return null;
    const command = this.queue.shift();
    if (command) {
      const p = this.pending.get(command.id);
      if (p) p.delivered = true;
    }
    return command || null;
  }
  async waitNext() {
    if (this.queue.length || this.stopped) return this.next();
    if (this.commandWaiter) throw new Error('A desktop command poll is already connected');
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout;
      const done = () => {
        clearTimeout(timer);
        this.commandWaiter = null;
        resolve();
      };
      timer = setTimeout(done, 8000);
      this.commandWaiter = done;
    });
    return this.next();
  }
  ack(id: string, result: CommandResult) {
    const p = this.pending.get(id);
    if (!p) return; // Late acknowledgements never rerun input.
    if (result.error) p.reject(new Error(String(result.error).slice(0, 300)));
    else p.resolve(result);
  }
  stop() {
    this.stopped = true;
    this.mode = 'human';
    this.epoch++;
    this.status = 'stopping';
    for (const p of [...this.pending.values()]) p.reject(new Error('Session stopped'));
    this.queue = [];
    this.event('system', 'Stopping desktop and terminating sandbox…');
    this.commandWaiter?.();
  }
}
