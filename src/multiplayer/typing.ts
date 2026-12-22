import type { MultiplayerPerson } from '../../shared/contracts/multiplayer.ts';

/** How long one typing signal lasts. Clients refresh it at most every few seconds while typing. */
export const TYPING_TTL_MS = 6000;
const MAX_ENTRIES = 10_000;

/**
 * Who is typing in which conversation. Callers check membership first; the
 * store only remembers short-lived signals. Async so a shared store (Redis)
 * can replace the in-process one when the web service runs more than one
 * instance.
 */
export interface TypingStore {
  touch(conversationId: string, person: MultiplayerPerson): Promise<void>;
  clear(conversationId: string, userId: string): Promise<void>;
  /** People typing in each listed conversation, oldest signal first. */
  typing(conversationIds: readonly string[]): Promise<Map<string, MultiplayerPerson[]>>;
}

type Entry = { person: MultiplayerPerson; startedAt: number; expiresAt: number };

/** Valid while one process serves every request (the hosted single coordinator). */
export class MemoryTypingStore implements TypingStore {
  readonly #conversations = new Map<string, Map<string, Entry>>();
  readonly #now: () => number;
  #size = 0;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async touch(conversationId: string, person: MultiplayerPerson): Promise<void> {
    const now = this.#now();
    let people = this.#conversations.get(conversationId);
    const prior = people?.get(person.id);
    if (!prior && this.#size >= MAX_ENTRIES) this.#prune(now);
    if (!prior && this.#size >= MAX_ENTRIES) return;
    if (!people) this.#conversations.set(conversationId, (people = new Map<string, Entry>()));
    if (!prior) this.#size++;
    people.set(person.id, {
      person,
      startedAt: prior && prior.expiresAt > now ? prior.startedAt : now,
      expiresAt: now + TYPING_TTL_MS,
    });
  }

  async clear(conversationId: string, userId: string): Promise<void> {
    const people = this.#conversations.get(conversationId);
    if (!people?.delete(userId)) return;
    this.#size--;
    if (!people.size) this.#conversations.delete(conversationId);
  }

  async typing(conversationIds: readonly string[]): Promise<Map<string, MultiplayerPerson[]>> {
    const now = this.#now(),
      result = new Map<string, MultiplayerPerson[]>();
    for (const id of conversationIds) {
      const people = this.#conversations.get(id);
      if (!people) continue;
      const live: Entry[] = [];
      for (const [userId, entry] of people) {
        if (entry.expiresAt > now) live.push(entry);
        else {
          people.delete(userId);
          this.#size--;
        }
      }
      if (!people.size) this.#conversations.delete(id);
      if (live.length)
        result.set(
          id,
          live.sort((a, b) => a.startedAt - b.startedAt).map((entry) => entry.person),
        );
    }
    return result;
  }

  #prune(now: number) {
    for (const [id, people] of this.#conversations) {
      for (const [userId, entry] of people)
        if (entry.expiresAt <= now) {
          people.delete(userId);
          this.#size--;
        }
      if (!people.size) this.#conversations.delete(id);
    }
  }
}
