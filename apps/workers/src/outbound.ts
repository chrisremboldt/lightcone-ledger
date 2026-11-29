import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { privateAddressLiteral, privateHostName, type OutgoingAddressRules } from '@ledger/domain';

export type AddressLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<readonly { address: string; family: number }[]>;

const REFUSAL =
  'This Ledger does not connect to its own server or a private network; whoever runs the server can allow it';

/**
 * Checks a hostname after DNS resolution so a name pointing at loopback, link-local or a private network cannot be
 * reached unless the rules allow private addresses.
 */
export async function resolvedAddressProblem(
  url: string,
  rules: OutgoingAddressRules,
  lookupAddress: AddressLookup = lookup,
): Promise<string | undefined> {
  if (rules.privateAddresses) return undefined;
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return 'Give a full https:// address';
  }
  if (privateHostName(host)) return REFUSAL;
  if (isIP(host)) return undefined;
  let records: readonly { address: string; family: number }[];
  try {
    records = await lookupAddress(host, { all: true, verbatim: true });
  } catch {
    return undefined;
  }
  if (records.some((record) => privateAddressLiteral(record.address))) return REFUSAL;
  return undefined;
}
