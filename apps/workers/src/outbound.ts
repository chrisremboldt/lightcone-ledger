import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { privateAddressLiteral } from '@ledger/domain';

export type AddressLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<readonly { address: string; family: number }[]>;

/**
 * Checks a hostname after DNS resolution so a name pointing at loopback, link-local or a private network cannot be
 * reached outside a local Ledger.
 */
export async function resolvedAddressProblem(
  url: string,
  httpAllowed: boolean,
  lookupAddress: AddressLookup = lookup,
): Promise<string | undefined> {
  if (httpAllowed) return undefined;
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return 'Give a full https:// address';
  }
  if (host === 'localhost' || host.endsWith('.localhost') || privateAddressLiteral(host))
    return 'Only a local Ledger connects to this computer or a private network';
  if (isIP(host)) return undefined;
  let records: readonly { address: string; family: number }[];
  try {
    records = await lookupAddress(host, { all: true, verbatim: true });
  } catch {
    return undefined;
  }
  if (records.some((record) => privateAddressLiteral(record.address)))
    return 'Only a local Ledger connects to this computer or a private network';
  return undefined;
}
