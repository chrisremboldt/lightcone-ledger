import {
  questionListOfRecord,
  type AssuranceBody,
  type OrganizationQuestionList,
  type PackAdoptionAcceptance,
  type RulePackVersion,
} from '@ledger/contracts';
import { canonicalDigest } from '@ledger/integrity';
import { DomainError, type PoolClient } from '@ledger/persistence';
import { adoptionEndSql } from './adoptions.js';

// Question lists (docs/design/audit-question-lists.md): declared by a pack file, pinned by an adoption, and copied
// whole into the record of an audit run from one.

/**
 * Why the question lists of a pack's versions cannot be registered together, or undefined. A list and version is
 * declared with one content: any change, even to a word, is a new version of the list.
 */
export function declaredQuestionListsProblem(versions: readonly RulePackVersion[]): string | undefined {
  const seen = new Map<string, { digest: string; packVersion: number }>();
  for (const version of versions)
    for (const list of version.questionLists ?? []) {
      const key = `${list.id}@${list.version}`;
      const earlier = seen.get(key);
      if (earlier && earlier.digest !== list.digest)
        return `Question list ${list.id} version ${list.version} is declared differently by pack versions ${earlier.packVersion} and ${version.version}. Any change to a list, even to a word, is a new version of the list.`;
      seen.set(key, { digest: list.digest, packVersion: version.version });
    }
  return undefined;
}

/**
 * The question lists an organization may run an audit from: those declared by the pack versions its adoptions pin
 * that have not ended or been succeeded by `at` and that no later adoption revises, by id and then the newest version first. A plain
 * read: it takes no lock.
 */
export async function organizationQuestionLists(
  client: PoolClient,
  tenantId: string,
  at: string = new Date().toISOString(),
): Promise<OrganizationQuestionList[]> {
  const rows = await client.query<{ record: PackAdoptionAcceptance }>(
    `SELECT a.record FROM organization_pack_adoptions a
     WHERE a.tenant_id=$1 AND a.organization_id=$2 AND ${adoptionEndSql('a')}>$3::timestamptz
       AND a.record->'pack' ? 'questionLists'
       AND NOT EXISTS (SELECT 1 FROM organization_pack_adoptions r WHERE r.tenant_id=a.tenant_id AND r.revises_id=a.id)
     ORDER BY a.pack_id COLLATE "C",(a.record->'pack'->>'version')::bigint DESC,a.accepted_revision DESC`,
    [tenantId, `organization:${tenantId}`, at],
  );
  const lists = new Map<string, OrganizationQuestionList>();
  for (const { record } of rows.rows)
    for (const list of record.pack.questionLists ?? []) {
      const key = `${list.id}@${list.version}`;
      if (!lists.has(key))
        lists.set(key, {
          ...list,
          pack: { id: record.pack.packId, version: record.pack.version, title: record.pack.title },
        });
    }
  return [...lists.values()].sort((left, right) =>
    left.id === right.id ? right.version - left.version : left.id < right.id ? -1 : 1,
  );
}

/**
 * Checks the question list an assurance draft carries. Chosen for the first time, it is one the organization's
 * adopted packs declare, copied whole. After that the record keeps it: a revision carries the same list, word for
 * word, whatever its pack has become, and only the answers and notes change.
 */
export async function requireQuestionList(
  client: PoolClient,
  tenantId: string,
  body: AssuranceBody,
  previous?: AssuranceBody,
): Promise<void> {
  const kept = previous?.questionList;
  const carried = body.questionList;
  if (!carried) {
    if (kept)
      throw new DomainError(
        400,
        'question_list_fixed',
        'This record was run from a question list and keeps it; answer a question not looked at so',
      );
    return;
  }
  if (canonicalDigest(questionListOfRecord(carried)) !== carried.digest)
    throw new DomainError(
      400,
      'question_list_changed',
      'The questions of the list were changed. A record carries its list word for word; only the answers and notes are the auditor’s',
    );
  if (kept) {
    if (kept.id !== carried.id || kept.version !== carried.version || kept.digest !== carried.digest)
      throw new DomainError(
        400,
        'question_list_fixed',
        `This record was run from ${kept.title}, version ${kept.version}, and keeps it. An audit from another list or version is a record of its own`,
      );
    if (kept.pack.id !== carried.pack.id || kept.pack.version !== carried.pack.version)
      throw new DomainError(400, 'question_list_fixed', 'A record keeps the pack version its list came from');
    return;
  }
  const offered = (await organizationQuestionLists(client, tenantId)).find(
    (list) => list.id === carried.id && list.version === carried.version && list.digest === carried.digest,
  );
  if (!offered || offered.pack.id !== carried.pack.id || offered.pack.version !== carried.pack.version)
    throw new DomainError(
      400,
      'question_list_unavailable',
      `Question list ${carried.id} version ${carried.version} is not one a pack your organization has adopted declares`,
    );
}
