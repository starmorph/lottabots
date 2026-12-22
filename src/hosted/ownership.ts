import type { Client } from 'pg';
import { randomUUID } from 'node:crypto';

export const ownershipConflictMessage = 'Another LottaBots process already owns this database';

/** Nonsecret metadata retained for compatibility with stopped older revisions.
 * The session advisory lock remains authoritative. Reservations must expire before
 * cold acquisition; no snapshot or credential state is restored. */
export type Ownership = {
  generation: string;
  ownerId: string;
  previous: {
    generation: string;
    ownerId: string | null;
    transferId: string | null;
    targetId: string | null;
    digest: string | null;
  };
};
export async function createOwnershipTable(client: Client) {
  await client.query(`CREATE TABLE IF NOT EXISTS runtime_ownership (
    id boolean PRIMARY KEY DEFAULT true CHECK(id), generation bigint NOT NULL DEFAULT 0,
    owner_id uuid, transfer_id uuid, target_id uuid, digest text, transfer_expires_at timestamptz,
    CHECK (digest IS NULL OR digest ~ '^[a-f0-9]{64}$')
  ); INSERT INTO runtime_ownership(id) VALUES (true) ON CONFLICT DO NOTHING;`);
}
export async function claimOwnership(
  client: Client,
  ownerId: string = randomUUID(),
): Promise<Ownership> {
  const result = await client.query<{
    generation: string;
    ownerId: string | null;
    transferId: string | null;
    targetId: string | null;
    digest: string | null;
    nextGeneration: string | null;
  }>(
    `WITH prior AS MATERIALIZED (SELECT * FROM runtime_ownership WHERE id=true FOR UPDATE),
    updated AS (UPDATE runtime_ownership SET generation=prior.generation+1, owner_id=$1,
      transfer_id=NULL,target_id=NULL,digest=NULL,transfer_expires_at=NULL FROM prior WHERE runtime_ownership.id=true
      AND (prior.target_id IS NULL OR prior.target_id=$1 OR prior.transfer_expires_at<=clock_timestamp())
      RETURNING runtime_ownership.generation)
    SELECT prior.generation::text, prior.owner_id::text AS "ownerId",
      prior.transfer_id::text AS "transferId", prior.target_id::text AS "targetId", prior.digest,
      updated.generation::text AS "nextGeneration" FROM prior LEFT JOIN updated ON true`,
    [ownerId],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Runtime ownership metadata is missing; run the explicit migration');
  if (!row.nextGeneration) throw new Error('Runtime ownership is reserved for another instance');
  return {
    generation: row.nextGeneration,
    ownerId,
    previous: {
      generation: row.generation,
      ownerId: row.ownerId,
      transferId: row.transferId,
      targetId: row.targetId,
      digest: row.digest,
    },
  };
}
