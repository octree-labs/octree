import { Resend } from 'resend';

import { replyToAddress } from './addresses';

export const resend = new Resend(process.env.RESEND_API_KEY);
export { FROM_ADDRESS } from './addresses';

/** See `replyToAddress` in lib/email/addresses.ts. */
export const REPLY_TO_ADDRESS: string | undefined = replyToAddress();
