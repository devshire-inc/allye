/**
 * Hand-off from the gate to the access mail (ALY-243 D-52). The gate only approves: after the approval transaction
 * COMMITS it calls this port with the entry id. The implementation (AccessMailDispatcher, ALY-243.3) issues the
 * access link through AccessLinkService with ttl = access_expires_at - now and sends the mail. A rejected promise is
 * caught and logged by the gate (gate.mail_port_failed) and never undoes the approval.
 */
export interface AccessMailPort {
  sendAccessMail(entryId: string): Promise<void>;
}

export const ACCESS_MAIL_PORT = Symbol('ACCESS_MAIL_PORT');

/** Default binding until the dispatcher exists: does nothing (the entry stays approved without a mail). */
export class NoopAccessMailPort implements AccessMailPort {
  async sendAccessMail(_entryId: string): Promise<void> {
    // intentionally empty
  }
}
