import { HttpException, HttpStatus } from '@nestjs/common';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';

/**
 * In-memory limits for the single API process (Doc 5 §07). Cloudflare's edge
 * rule sits in front; durable per-account lockout moves to the rate_limits
 * table when sign-in hardening lands.
 */
const perAccount = new RateLimiterMemory({ keyPrefix: 'signin_acct', points: 5, duration: 15 * 60 });
const perIp = new RateLimiterMemory({ keyPrefix: 'auth_ip', points: 30, duration: 15 * 60 });
/** Slows a spread-out attack on one account from many addresses. */
const perEmail = new RateLimiterMemory({ keyPrefix: 'signin_email', points: 20, duration: 60 * 60 });

/** Second-factor codes: five tries per account per 15 minutes, from any address. */
const perMfaUser = new RateLimiterMemory({ keyPrefix: 'mfa_user', points: 5, duration: 15 * 60 });
/**
 * Sign-in codes on WhatsApp cost money and ring someone's phone. The database holds each person to five an
 * hour; this holds one number to that, whoever asks. Codes to a number someone only typed are counted apart,
 * so a stranger typing yours does not use up the ones you sign in with.
 */
const perIpCodes = new RateLimiterMemory({ keyPrefix: 'code_ip', points: 20, duration: 60 * 60 });
const perCodePhone = new RateLimiterMemory({ keyPrefix: 'code_phone', points: 5, duration: 60 * 60 });
export const limitCodeSends = (ip: string) => guard(() => perIpCodes.consume(ip));
const codeKey = (phone: string, typed: boolean) => `${typed ? 'typed' : 'used'}:${phone}`;
/** False when the number has had its five. Give it back when nothing was sent. */
export const takeCodeSend = (phone: string, typed: boolean) => perCodePhone.consume(codeKey(phone, typed)).then(() => true, () => false);
export const giveBackCodeSend = (phone: string, typed: boolean) => perCodePhone.reward(codeKey(phone, typed));
/** Invitation lookups: tokens are unguessable, this only stops scanning. */
const perIpInvites = new RateLimiterMemory({ keyPrefix: 'invite_ip', points: 30, duration: 15 * 60 });

export async function limitAuth(ip: string, email?: string): Promise<void> {
  await guard(async () => {
    await perIp.consume(ip);
    if (email) {
      await perAccount.consume(`${ip}:${email}`);
      await perEmail.consume(email);
    }
  });
}

export const limitMfa = (ip: string, userId: string) => guard(async () => {
  await perIp.consume(ip);
  await perMfaUser.consume(userId);
});
export const clearMfaLimit = (userId: string) => perMfaUser.delete(userId);

/**
 * Password changes: five per account per 15 minutes, from any address. The
 * caller is already signed in, so this does not spend the address's sign-in
 * budget, which other people behind the same address share.
 */
const perPasswordUser = new RateLimiterMemory({ keyPrefix: 'password_user', points: 5, duration: 15 * 60 });
export const limitPasswordChange = (userId: string) => guard(() => perPasswordUser.consume(userId));
const perVerifyUser = new RateLimiterMemory({ keyPrefix: 'verify_user', points: 5, duration: 60 * 60 });
export const limitVerifySend = (userId: string) => guard(() => perVerifyUser.consume(userId));
export const limitInvites = (ip: string) => guard(() => perIpInvites.consume(ip));

/**
 * Lead intake. A website sends every visitor's enquiry from its own few
 * addresses, so the budget is per key, not per address: generous for a busy
 * form, small enough to stop a leaked key flooding a workspace. Unknown keys
 * spend a per-address budget, which stops guessing.
 */
const perIntakeKey = new RateLimiterMemory({ keyPrefix: 'intake_key', points: 120, duration: 10 * 60 });
const perIpBadIntake = new RateLimiterMemory({ keyPrefix: 'intake_bad_ip', points: 20, duration: 15 * 60 });
export const limitIntake = (keyHash: string) => guard(() => perIntakeKey.consume(keyHash));
export const limitBadIntake = (ip: string) => guard(() => perIpBadIntake.consume(ip));
/** Refuses an address that has used up its bad-key budget, without spending any of it. */
export const checkBadIntake = (ip: string) => guard(async () => {
  const used = await perIpBadIntake.get(ip);
  if (used && used.consumedPoints >= perIpBadIntake.points) throw used;
});

/** Opening shared documents: plenty for a client reading theirs, too few for guessing links. */
const perIpDocuments = new RateLimiterMemory({ keyPrefix: 'document_ip', points: 60, duration: 15 * 60 });
export const limitDocuments = (ip: string) => guard(() => perIpDocuments.consume(ip));

/**
 * Public forms. People behind one office address share its budget, so it is
 * roomy; the per-form one stops a spread-out flood filling a workspace.
 */
const perIpFormReads = new RateLimiterMemory({ keyPrefix: 'form_read_ip', points: 300, duration: 15 * 60 });
const perIpFormSends = new RateLimiterMemory({ keyPrefix: 'form_send_ip', points: 20, duration: 10 * 60 });
const perForm = new RateLimiterMemory({ keyPrefix: 'form', points: 60, duration: 60 });
export const limitFormRead = (ip: string) => guard(() => perIpFormReads.consume(ip));
export const limitFormSend = (ip: string) => guard(() => perIpFormSends.consume(ip));
/** Pages are read by the web server for its visitors, so this is per page as well: someone calling us directly uses up only their own share. */
const perLandingPage = new RateLimiterMemory({ keyPrefix: 'landing_page', points: 600, duration: 60 });
const perIpVisits = new RateLimiterMemory({ keyPrefix: 'landing_visit_ip', points: 60, duration: 15 * 60 });
export const limitLandingRead = (pageId: string, ip: string) => guard(() => perLandingPage.consume(`${ip}/${pageId}`));
export const limitVisit = (ip: string) => guard(() => perIpVisits.consume(ip));
/** Looking at free times while choosing one; each look is a database search. */
const perIpBookingReads = new RateLimiterMemory({ keyPrefix: 'booking_read_ip', points: 300, duration: 15 * 60 });
export const limitBookingRead = (ip: string) => guard(() => perIpBookingReads.consume(ip));
const perIpBookingSends = new RateLimiterMemory({ keyPrefix: 'booking_send_ip', points: 20, duration: 10 * 60 });
export const limitBookingSend = (ip: string) => guard(() => perIpBookingSends.consume(ip));
export const limitForm = (formId: string) => guard(() => perForm.consume(formId));

/** Web chat: per address, per conversation, and new conversations per widget, so a flood cannot fill an inbox. */
const perIpChatReads = new RateLimiterMemory({ keyPrefix: 'chat_read_ip', points: 600, duration: 15 * 60 });
const perIpChatSends = new RateLimiterMemory({ keyPrefix: 'chat_send_ip', points: 60, duration: 5 * 60 });
const perChat = new RateLimiterMemory({ keyPrefix: 'chat', points: 20, duration: 60 });
const perWidgetStarts = new RateLimiterMemory({ keyPrefix: 'chat_start', points: 60, duration: 60 });
export const limitChatRead = (ip: string) => guard(() => perIpChatReads.consume(ip));
export const limitChatSend = (ip: string) => guard(() => perIpChatSends.consume(ip));
export const limitChat = (tokenHash: string) => guard(() => perChat.consume(tokenHash));
export const limitChatStart = (widgetId: string) => guard(() => perWidgetStarts.consume(widgetId));

/** The client portal: its own budgets, so a client's typos never lock the team out. */
const perIpPortal = new RateLimiterMemory({ keyPrefix: 'portal_ip', points: 30, duration: 15 * 60 });
const perPortalAccount = new RateLimiterMemory({ keyPrefix: 'portal_acct', points: 10, duration: 15 * 60 });
/** From any address: far above a client's own tries, far below guessing a password. */
const perPortalAccountAnywhere = new RateLimiterMemory({ keyPrefix: 'portal_acct_all', points: 100, duration: 60 * 60 });
const perIpPortalLinks = new RateLimiterMemory({ keyPrefix: 'portal_link_ip', points: 30, duration: 15 * 60 });
const perPortalAnswers = new RateLimiterMemory({ keyPrefix: 'portal_answer', points: 30, duration: 60 * 60 });
export const limitPortalSignIn = (ip: string, account: string) => guard(async () => {
  await perIpPortal.consume(ip);
  await perPortalAccount.consume(`${ip}:${account}`);
  await perPortalAccountAnywhere.consume(account);
});
export const limitPortalLinks = (ip: string) => guard(() => perIpPortalLinks.consume(ip));
export const limitPortalAnswers = (portalUserId: string) => guard(() => perPortalAnswers.consume(portalUserId));

/** Forgotten passwords: few enough that nobody can fill someone else's mailbox. */
const perForgottenEmail = new RateLimiterMemory({ keyPrefix: 'forgot_email', points: 3, duration: 60 * 60 });
export const limitForgot = (ip: string, email: string) => guard(async () => {
  await perIp.consume(ip);
  await perForgottenEmail.consume(email);
});
const perIpEmailLinks = new RateLimiterMemory({ keyPrefix: 'email_link_ip', points: 30, duration: 15 * 60 });
export const limitEmailLinks = (ip: string) => guard(() => perIpEmailLinks.consume(ip));
const perIpEmailFeedback = new RateLimiterMemory({ keyPrefix: 'email_feedback_ip', points: 600, duration: 60 });
export const limitEmailFeedback = (ip: string) => guard(() => perIpEmailFeedback.consume(ip));

/** Keys are tried at Razorpay when saved, so nobody can use that to guess someone else's. */
const perUserPaymentKeys = new RateLimiterMemory({ keyPrefix: 'payment_keys', points: 10, duration: 15 * 60 });
export const limitPaymentKeys = (userId: string) => guard(() => perUserPaymentKeys.consume(userId));
const perPaymentAccount = new RateLimiterMemory({ keyPrefix: 'payment_calls', points: 600, duration: 60 });
/** Per caller too: someone who learns an account's address cannot shut Razorpay out. */
export const limitPaymentCalls = (accountId: string, ip: string) => guard(() => perPaymentAccount.consume(`${ip}/${accountId}`));

/** By address: one bucket for all would let anyone use it up and shut Razorpay out. */
const perIpBillingHook = new RateLimiterMemory({ keyPrefix: 'billing_hook_ip', points: 600, duration: 60 });
export const limitBillingHook = (ip: string) => guard(() => perIpBillingHook.consume(ip));

/** Each of these calls Razorpay. */
const perUserBilling = new RateLimiterMemory({ keyPrefix: 'billing', points: 30, duration: 15 * 60 });
export const limitBilling = (userId: string) => guard(() => perUserBilling.consume(userId));

const perUserGoogle = new RateLimiterMemory({ keyPrefix: 'google', points: 20, duration: 15 * 60 });
export const limitGoogle = (userId: string) => guard(() => perUserGoogle.consume(userId));

/** Meta calls from many addresses, each with a lot to tell. */
const perIpWhatsapp = new RateLimiterMemory({ keyPrefix: 'whatsapp_hook_ip', points: 3000, duration: 60 });
export const limitWhatsappHook = (ip: string) => guard(() => perIpWhatsapp.consume(ip));

/** One report for each SMS that goes out. */
const perIpSms = new RateLimiterMemory({ keyPrefix: 'sms_hook_ip', points: 3000, duration: 60 });
export const limitSmsHook = (ip: string) => guard(() => perIpSms.consume(ip));

const perUserAi = new RateLimiterMemory({ keyPrefix: 'ai', points: 20, duration: 5 * 60 });
/** Asked by our own web server for all its visitors, which it remembers for a minute. */
const perIpHosts = new RateLimiterMemory({ keyPrefix: 'hosts_ip', points: 6000, duration: 60 });
export const limitHosts = (ip: string) => guard(() => perIpHosts.consume(ip));
const perUserDomains = new RateLimiterMemory({ keyPrefix: 'domains_user', points: 30, duration: 60 * 60 });
export const limitDomains = (userId: string) => guard(() => perUserDomains.consume(userId));
export const limitAi = (userId: string) => guard(() => perUserAi.consume(userId));

/** Each PDF starts a browser. */
const perReaderPdfs = new RateLimiterMemory({ keyPrefix: 'pdf', points: 30, duration: 10 * 60 });
export const limitPdfs = (userIdOrIp: string) => guard(() => perReaderPdfs.consume(userIdOrIp));

const perUserMails = new RateLimiterMemory({ keyPrefix: 'mail_send', points: 100, duration: 60 * 60 });
export const limitMail = (userId: string) => guard(() => perUserMails.consume(userId));

const perUserUploads = new RateLimiterMemory({ keyPrefix: 'file_upload', points: 200, duration: 15 * 60 });
export const limitFileUploads = (userId: string) => guard(() => perUserUploads.consume(userId));

/** The public API: per key, whatever address it is used from. */
export const API_CALLS_PER_MINUTE = 120;
const perApiKey = new RateLimiterMemory({ keyPrefix: 'api_key', points: API_CALLS_PER_MINUTE, duration: 60 });
/** Seconds to wait when the key has used up its minute, else 0. */
export async function spendApiCall(keyId: string): Promise<number> {
  try {
    await perApiKey.consume(keyId);
    return 0;
  } catch (res) {
    if (res instanceof RateLimiterRes) return Math.max(1, Math.ceil(res.msBeforeNext / 1000));
    throw res;
  }
}

async function guard(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (res) {
    if (res instanceof RateLimiterRes) {
      throw new HttpException(
        { error: { code: 'rate_limited', message: `Too many attempts. Try again in ${Math.ceil(res.msBeforeNext / 60000)} minutes.` } },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    throw res;
  }
}

/** A successful sign-in clears that address's failures (not the per-email budget). */
export async function clearAccountLimit(ip: string, email: string): Promise<void> {
  await perAccount.delete(`${ip}:${email}`);
}
