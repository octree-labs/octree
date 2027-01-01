/**
 * Who provides Octree, as named in billing notices (the price-change
 * follow-up's "Your agreement after the change" block). Read from the
 * environment at call time, documented in .env.example:
 *
 *   BUSINESS_LEGAL_NAME       required
 *   BUSINESS_POSTAL_ADDRESS   required
 *   BUSINESS_PHONE            optional, shown only when set
 *
 * null while the name or the address is missing: the price-change job then
 * sends no follow-up (and so moves nobody to a new price). The repository is
 * public, so these are never written into code.
 */
export interface BusinessDetails {
  legalName: string;
  postalAddress: string;
  phone: string | null;
}

export function getBusinessDetails(env: NodeJS.ProcessEnv = process.env): BusinessDetails | null {
  const legalName = env.BUSINESS_LEGAL_NAME?.trim();
  const postalAddress = env.BUSINESS_POSTAL_ADDRESS?.trim();
  if (!legalName || !postalAddress) return null;
  return { legalName, postalAddress, phone: env.BUSINESS_PHONE?.trim() || null };
}

/** Stand-ins for the preview email, so the layout can be checked before the details are set. */
export const PLACEHOLDER_BUSINESS_DETAILS: BusinessDetails = {
  legalName: '[BUSINESS_LEGAL_NAME]',
  postalAddress: '[BUSINESS_POSTAL_ADDRESS]',
  phone: '[BUSINESS_PHONE, optional]',
};
