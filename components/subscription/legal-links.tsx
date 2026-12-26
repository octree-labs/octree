import Link from 'next/link';

import { PRIVACY_URL, REFUND_POLICY_PATH, TERMS_URL } from '@/data/constants';
import { cn } from '@/lib/utils';

/**
 * Terms, privacy and the refund policy, under every checkout button (the
 * onboarding plan step, /buy, the paywall dialog). Terms and privacy are
 * pages of the marketing site and open in a new tab, so a buyer never loses
 * the plan they had selected.
 */
export function LegalLinks({ className }: { className?: string }) {
  const link = 'underline underline-offset-2 hover:text-foreground';
  return (
    <p className={cn('text-center text-xs text-muted-foreground', className)}>
      <a href={TERMS_URL} target="_blank" rel="noopener noreferrer" className={link}>
        Terms
      </a>
      {' · '}
      <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className={link}>
        Privacy
      </a>
      {' · '}
      <Link href={REFUND_POLICY_PATH} target="_blank" className={link}>
        Refund policy
      </Link>
    </p>
  );
}
