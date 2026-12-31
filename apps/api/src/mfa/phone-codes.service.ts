import { createHmac, randomInt } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { MetaSaid, MetaTrouble, sql, whatsappSignInCode, withoutTenant, type Db } from '@c2b/db';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';

/** `sent`: on its way. `wait`: the last one is under a minute old and still works. `limit`: five in an hour. `failed`: WhatsApp did not take it. `admin`, `on`, `off`: not for this person. */
export type PhoneCodeOutcome = 'sent' | 'wait' | 'limit' | 'failed' | 'admin' | 'on' | 'off';

interface Put { outcome: PhoneCodeOutcome; phone: string | null }

/** Sign-in codes on WhatsApp, sent from the product's own number (not from a customer's). */
@Injectable()
export class PhoneCodesService {
  private readonly log = new Logger('PhoneCodesService');
  constructor(@Inject(DB) private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  get on(): boolean {
    return !!this.config.SIGNIN_WHATSAPP_TOKEN;
  }

  /** Six digits are quickly guessed from a plain hash, so the stored one needs our secret too. */
  hash(userId: string, code: string): string {
    return createHmac('sha256', this.config.SESSION_SECRET).update(`phone-code.${userId}.${code}`).digest('hex');
  }

  /** Names the number a challenge was made for, without revealing it. */
  stamp(phone: string): string {
    return createHmac('sha256', this.config.SESSION_SECRET).update(`mfa-phone.${phone}`).digest('base64url').slice(0, 22);
  }

  /** Sends a code to the number in use, or to `phone` while turning this on. */
  async send(userId: string, phone: string | null = null): Promise<PhoneCodeOutcome> {
    const { SIGNIN_WHATSAPP_TOKEN: token, SIGNIN_WHATSAPP_NUMBER_ID: number, SIGNIN_WHATSAPP_TEMPLATE: template } = this.config;
    if (!token || !number) return 'failed';
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const hash = this.hash(userId, code);
    // Kept before it is sent: the message can arrive before Meta answers us.
    const [put] = await withoutTenant(this.db, async (tx) =>
      (await tx.execute(sql`select outcome, phone from auth_phone_code_put(${phone}, ${hash})`)) as unknown as Put[] | { rows: Put[] }, { actorId: userId }).then((r) => (Array.isArray(r) ? r : r.rows));
    if (put?.outcome !== 'sent' || !put.phone) return put?.outcome ?? 'off';
    try {
      await whatsappSignInCode(token, number, template, put.phone, code);
      return 'sent';
    } catch (err) {
      // No answer in time: it may still arrive, so the code stays good.
      if (err instanceof MetaTrouble && err.unsure) {
        this.log.warn('WhatsApp gave no clear answer about a sign-in code');
        return 'sent';
      }
      // Meta's own words may name the number.
      this.log.error(`WhatsApp refused a sign-in code: ${err instanceof MetaSaid ? `error ${err.code}` : 'no answer it could use'}`);
      await withoutTenant(this.db, (tx) => tx.execute(sql`select auth_phone_code_unsent(${hash})`), { actorId: userId });
      return 'failed';
    }
  }
}
