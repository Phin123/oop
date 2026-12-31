import { randomUUID } from 'node:crypto';

export interface PushMessage {
  platform: 'ios' | 'android';
  token: string;
  title: string;
  body: string;
  /** Stable across retries, so the phone replaces a repeat instead of showing it twice. */
  replacementKey: string;
  /** Identifies this notification when the user acts on it. Null for a summary. */
  notificationId: string | null;
  itemId: string | null;
}

export type SendResult =
  | { ok: true; providerId: string }
  | { ok: false; reason: 'invalid_token' | 'temporary' | 'rejected'; error: string };

export interface PushSender {
  send(message: PushMessage): Promise<SendResult>;
}

/**
 * Stand-in until APNs (Phase 2) and FCM (Phase 4) are connected. Nothing reaches a phone.
 * Logs identifiers only: titles and intentions are private.
 */
export class LogSender implements PushSender {
  readonly #log: (fields: object, message: string) => void;
  constructor(log: (fields: object, message: string) => void) { this.#log = log; }
  async send(m: PushMessage): Promise<SendResult> {
    const providerId = `log:${randomUUID()}`;
    this.#log({ platform: m.platform, notificationId: m.notificationId, itemId: m.itemId, providerId }, 'reminder (not really sent)');
    return { ok: true, providerId };
  }
}
