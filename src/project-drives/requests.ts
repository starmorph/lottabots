import { randomUUID } from 'node:crypto';
import type { RuntimeDeps } from '../runtime-types.ts';
import { driveResult, type driveRequest } from './reader.ts';
import type {
  DrivePage,
  DrivePreview,
  DriveChange,
  DriveAttachment,
} from '../../shared/contracts/project-drive.ts';
import { isRecord } from '../../shared/contracts/validation.ts';

type DriveRequest = ReturnType<typeof driveRequest>;
type Ticket = {
  sandboxId: string;
  request: DriveRequest;
  authorize: () => Promise<unknown>;
  claimed: boolean;
  finish: (value: DrivePage | DrivePreview | DriveAttachment | DriveChange | Error) => void;
};

/** Per-tenant, single-claim Workflow requests. Only the opaque ID goes into Workflow history. */
export class DriveRequests {
  private readonly tickets = new Map<string, Ticket>();
  get busy() {
    return this.tickets.size > 0;
  }
  run(
    dispatch: RuntimeDeps['dispatch'],
    sandboxId: string,
    request: DriveRequest,
    authorize: Ticket['authorize'],
  ) {
    if (this.tickets.size >= 24) throw new Error('Drive is busy. Try again shortly.');
    const mutation =
      request.mode === 'upload' || request.mode === 'edit' || request.mode === 'create';
    const id = randomUUID();
    return new Promise<DrivePage | DrivePreview | DriveAttachment | DriveChange>(
      (resolve, reject) => {
        const finish = (
          value: DrivePage | DrivePreview | DriveAttachment | DriveChange | Error,
        ) => {
          if (!this.tickets.delete(id)) return;
          clearTimeout(timer);
          if (value instanceof Error) reject(value);
          else resolve(value);
        };
        const timer = setTimeout(
          () =>
            finish(
              new Error(
                mutation
                  ? 'Drive change outcome unknown. Inspect the file before any further changes.'
                  : 'Drive read timed out. Refresh to try again.',
              ),
            ),
          60000,
        );
        this.tickets.set(id, { request, sandboxId, authorize, claimed: false, finish });
        void dispatch(mutation ? 'edit-drive' : 'inspect-drive', id).catch(() =>
          finish(new Error('Drive Workflow is unavailable.')),
        );
      },
    );
  }
  async claim(id: string) {
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.claimed) throw new Error('Drive request is stale');
    ticket.claimed = true;
    try {
      await ticket.authorize();
    } catch (error) {
      ticket.finish(new Error('Drive access changed before execution.'));
      throw error;
    }
    if (this.tickets.get(id) !== ticket) throw new Error('Drive request expired');
    return { sandboxId: ticket.sandboxId, request: ticket.request };
  }
  async complete(id: string, value: unknown) {
    const ticket = this.tickets.get(id);
    if (!ticket?.claimed) throw new Error('Drive request is stale');
    try {
      await ticket.authorize();
      if (isRecord(value) && value.failed === true)
        throw new Error(
          'The drive operation could not be confirmed. Inspect the file before making changes.',
        );
      ticket.finish(driveResult(ticket.request, value));
    } catch (error) {
      ticket.finish(error instanceof Error ? error : new Error('Drive read failed'));
    }
  }
  close() {
    for (const ticket of this.tickets.values()) ticket.finish(new Error('Drive reader stopped'));
  }
}
