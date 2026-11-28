#!/usr/bin/env node
// Prints a new Ed25519 key for signing journal checkpoints, in the two forms Ledger's settings take, and its public
// key. It writes nothing: copy what you need, and keep the private key where only the workers read it.
import { createHash, generateKeyPairSync } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
console.log(`# A new signing key for journal checkpoints. Nothing was written to disk.
#
# The private key. Give it to the workers only, in one of two ways:
#
# 1. As a file readable only by the workers, with LEDGER_CHECKPOINT_KEY_FILE set to its path:
${privateKey.export({ format: 'pem', type: 'pkcs8' }).trim()}
#
# 2. Or as one line in the workers' settings:
LEDGER_CHECKPOINT_KEY=${privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')}
#
# The name this deployment signs under. Choose it once and never change it:
# LEDGER_CHECKPOINT_ORIGIN=ledger.example.org
#
# The public key. Give it to whoever checks your records, and keep a printed copy with your backups:
LEDGER_CHECKPOINT_PUBLIC_KEY=${raw.toString('base64')}
# SHA-256 of the public key: ${createHash('sha256').update(raw).digest('hex')}`);
