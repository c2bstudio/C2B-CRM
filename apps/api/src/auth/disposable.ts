/**
 * Throwaway mailboxes seen most. A new account must confirm its address, so
 * this only stops the easiest way to take one trial after another.
 * shortcut: a short list by hand, use a kept-up list when abuse shows others.
 */
const DOMAINS = new Set(`
10minutemail.com 10minutemail.net 10minutemail.org 1secmail.com 1secmail.net 1secmail.org 20minutemail.com 33mail.com anonaddy.me burnermail.io byom.de
crazymailing.com cuvox.de dayrep.com discard.email discardmail.com discardmail.de dispostable.com drdrb.com dropmail.me einrot.com emailfake.com
emailondeck.com emailtemporanea.com fakeinbox.com fakemail.net fakemailgenerator.com fleckens.hu getairmail.com getnada.com grr.la guerrillamail.biz
guerrillamail.com guerrillamail.de guerrillamail.info guerrillamail.net guerrillamail.org guerrillamailblock.com gustr.com harakirimail.com inboxbear.com inboxkitten.com
incognitomail.org jetable.org jourrapide.com linshiyouxiang.net mail-temp.com mail.tm mailcatch.com maildrop.cc mailexpire.com mailinator.com mailinator.net
mailinator2.com mailnesia.com mailnull.com mailpoof.com mailsac.com mailtemp.net minuteinbox.com moakt.com mohmal.com mytemp.email mytrashmail.com nada.email
owlymail.com pokemail.net rhyta.com sharklasers.com spam4.me spambog.com spambox.us spamgourmet.com superrito.com teleworm.us temp-mail.io temp-mail.org
tempail.com tempmail.dev tempmail.net tempmail.plus tempmailo.com tempr.email throwawaymail.com tmail.ws tmailor.com tmpmail.net tmpmail.org trash-mail.com
trashmail.com trashmail.de trashmail.net trashmail.ws trbvm.com wegwerfmail.de yopmail.com yopmail.fr yopmail.net
`.trim().split(/\s+/));

export function isDisposable(email: string): boolean {
  const parts = email.slice(email.lastIndexOf('@') + 1).toLowerCase().split('.');
  return parts.some((_, i) => DOMAINS.has(parts.slice(i).join('.')));
}
