import { OWN_ORIGIN } from './host-page';

export const REF_COOKIE = 'c2b_ref';
/** The partner whose link was opened here last, if any. */
export const partnerRef = () => new RegExp(`(?:^|; )${REF_COOKIE}=([a-z0-9]{8})(?:;|$)`).exec(document.cookie)?.[1];
export const forgetPartnerRef = () => { document.cookie = `${REF_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`; };
export const partnerLink = (code: string) => `${OWN_ORIGIN || window.location.origin}/r/${code}`;
export const TIER_NAME = { registered: 'Registered', silver: 'Silver', gold: 'Gold' } as const;
export const percent = (bp: number) => `${bp / 100}%`;
