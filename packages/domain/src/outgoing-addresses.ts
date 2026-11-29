import { isIP } from 'node:net';

/**
 * What an address Ledger calls on an organization's behalf may be: a webhook, or an operator's Ledger a program
 * owner follows. The scheme and the network are two separate rules. A person who sets such an address is not always
 * the person who runs the server, so an address on the server itself or a private network is refused unless whoever
 * runs the server allows it.
 */
export interface OutgoingAddressRules {
  /** Whether an http:// address is called: only with `LEDGER_ENV=local`. */
  http: boolean;
  /** Whether an address on this computer or a private network is called. */
  privateAddresses: boolean;
}

/**
 * The rules from the environment, read once at start. `LEDGER_PRIVATE_ADDRESSES=allow` accepts an address on this
 * computer or a private network; unset or `refuse`, only a local Ledger calls one. It never changes the scheme rule.
 */
export function outgoingAddressRules(env: NodeJS.ProcessEnv, ledgerEnv: string): OutgoingAddressRules {
  const chosen = env.LEDGER_PRIVATE_ADDRESSES?.trim().toLowerCase();
  if (chosen && chosen !== 'allow' && chosen !== 'refuse')
    throw new Error(`LEDGER_PRIVATE_ADDRESSES must be allow or refuse; it is ${chosen}`);
  const local = ledgerEnv === 'local';
  return { http: local, privateAddresses: local || chosen === 'allow' };
}

function inRange(parts: number[], base: number[], bits: number): boolean {
  let left = bits;
  for (let index = 0; index < base.length && left > 0; index++, left -= 8) {
    const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff;
    if (((parts[index] ?? 0) & mask) !== (base[index]! & mask)) return false;
  }
  return true;
}

const PRIVATE_V4: [number[], number][] = [
  [[0], 8],
  [[10], 8],
  [[100, 64], 10],
  [[127], 8],
  [[169, 254], 16],
  [[172, 16], 12],
  [[192, 168], 16],
];

/** Whether an address literal is loopback, private, link-local or unspecified. */
export function privateAddressLiteral(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  const kind = isIP(bare);
  if (kind === 4) {
    const parts = bare.split('.').map(Number);
    return PRIVATE_V4.some(([base, bits]) => inRange(parts, base, bits));
  }
  if (kind === 6) {
    if (bare === '::' || bare === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
    if (mapped) return privateAddressLiteral(mapped[1]!);
    // An address parser writes a mapped IPv4 address in hexadecimal: ::ffff:a00:1 is 10.0.0.1.
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
    if (hex) {
      const [high, low] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)];
      return privateAddressLiteral(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }
    return /^f[cd]/.test(bare) || /^fe[89ab]/.test(bare);
  }
  return false;
}

/** Whether a URL's host names this computer or a private network by its own words: `localhost` or an address. */
export function privateHostName(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || privateAddressLiteral(host);
}
