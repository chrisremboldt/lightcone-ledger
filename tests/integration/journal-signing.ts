import { randomUUID } from 'node:crypto';
import { createApp } from '../../apps/api/src/index.js';
import { leaseJournalTrees, processJournalTree } from '../../apps/workers/src/index.js';
import { MemoryObjectStore, type Pool } from '../../packages/persistence/src/index.js';
import { toySigner } from '../unit/journal-proof-fixture.js';

/**
 * Runs part of a test as a deployment that signs checkpoints of its journal: the process is given a signing key for
 * as long as `run` takes, and `pass` counts one organization's journal entries into its tree and signs a checkpoint,
 * with the workers' own functions. Afterwards the process has no key again, as the rest of the file expects.
 */
export async function withJournalSigning<T>(
  pools: { app: Pool; admin: Pool; worker: Pool },
  run: (signing: { keys: Buffer[]; pass: (tenantId: string) => Promise<void> }) => Promise<T>,
): Promise<T> {
  const signer = toySigner();
  const keys = { origin: 'ledger.example.org', current: signer.publicKey, retired: [] };
  // Starting an API is what tells the process which keys the deployment signs with.
  const configure = async (value: typeof keys | null) =>
    (
      await createApp({ pool: pools.app, env: 'test', objectStore: new MemoryObjectStore(), journalCheckpoints: value })
    ).close();
  await configure(keys);
  try {
    return await run({
      keys: [signer.publicKey],
      pass: async (tenantId) => {
        // The lease function gives every organization its tree row; those leases are given back at once.
        const first = randomUUID();
        await leaseJournalTrees(pools.worker, { owner: first, limit: 100, leaseSeconds: 5 });
        await pools.admin.query('UPDATE journal_trees SET lease_owner=NULL,lease_until=NULL WHERE lease_owner=$1', [
          first,
        ]);
        const worker = (
          await pools.admin.query<{ id: string }>(
            "SELECT id FROM principals WHERE tenant_id=$1 AND kind='worker' AND active ORDER BY id LIMIT 1",
            [tenantId],
          )
        ).rows[0]!.id;
        for (let more = true; more;) {
          const owner = randomUUID();
          const leased = await pools.admin.query<{ generation: string }>(
            `UPDATE journal_trees SET lease_owner=$1,lease_until=clock_timestamp()+interval '60 seconds',
               generation=generation+1 WHERE tenant_id=$2 RETURNING generation::text`,
            [owner, tenantId],
          );
          const result = await processJournalTree(
            pools.worker,
            { tenant_id: tenantId, generation: leased.rows[0]!.generation, lease_owner: owner, worker_id: worker },
            {
              signing: { ...keys, signers: [signer], intervalSeconds: 3600, timestampUrl: null },
              addresses: { http: true, privateAddresses: true },
              askedSeconds: 0,
            },
          );
          more = Boolean(result?.more);
        }
      },
    });
  } finally {
    await configure(null);
  }
}
