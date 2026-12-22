/** A deliberate agent stop with fixed, user-facing text. The sandbox guest
 * forwards its message unchanged; other guest errors stay generic because they
 * may carry task content. Never build the message from untrusted input. */
export class AgentStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentStop';
  }
}
