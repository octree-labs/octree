import { Check } from 'lucide-react';

import { offerValueStack } from '@/lib/offer-v2/offer';

/**
 * What Pro includes, as checkmarks (/buy, the /generate preview's upgrade
 * card). The lines come from `offerValueStack` (lib/offer-v2/offer.ts), the
 * one list of what Pro actually ships, so this cannot drift into claims the
 * product does not back. (Until 2026-12-26 it listed citation search,
 * error-catching and "unlimited projects" as Pro features: the first two do
 * not exist as described, and projects are unlimited on every plan.)
 */
export function FeatureList() {
  return (
    <ul className="space-y-3">
      {offerValueStack().map((text) => (
        <li key={text} className="flex gap-3">
          <Check className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="text-sm leading-5 text-muted-foreground">{text}</span>
        </li>
      ))}
    </ul>
  );
}
