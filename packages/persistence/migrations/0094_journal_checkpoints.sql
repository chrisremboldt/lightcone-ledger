-- Signed, time-stamped checkpoints of the journal (docs/design/journal-checkpoints.md). An organization's journal is
-- one hash chain per stream; a worker counts its entries into one Merkle tree (RFC 6962) in the order it first sees
-- them committed, signs the tree's head from time to time, and may ask a time-stamp authority for a token over each
-- signed head. Nothing here changes how an entry is written: no trigger on journal_events, no new column on it.

-- One row per organization: the name its tree goes by outside (never the organization's own id, which is made from
-- its name) and the lease of the pass that counts its entries. asked_from is the earliest time a pass an export asked
-- for may run.
CREATE TABLE journal_trees (
 tenant_id text PRIMARY KEY REFERENCES tenants(id),
 journal_id text NOT NULL UNIQUE CHECK(journal_id ~ '^[a-f0-9]{16}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 asked_from timestamptz NOT NULL DEFAULT clock_timestamp(),
 generation bigint NOT NULL DEFAULT 0,lease_owner text,lease_until timestamptz
);
CREATE FUNCTION ledger_journal_tree_changes() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_OP='DELETE' OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.journal_id IS DISTINCT FROM OLD.journal_id
  OR NEW.created_at IS DISTINCT FROM OLD.created_at
 THEN RAISE EXCEPTION 'a journal tree keeps its name';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER journal_tree_changes BEFORE UPDATE OR DELETE ON journal_trees
 FOR EACH ROW EXECUTE FUNCTION ledger_journal_tree_changes();

-- An export asks for a checkpoint that covers it: one row, inserted last by the command that makes the export, and
-- removed by the pass that served it.
CREATE TABLE journal_checkpoint_requests (
 tenant_id text NOT NULL REFERENCES tenants(id),id text NOT NULL,
 requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id)
);

-- The order: each journal entry the tree holds, at its leaf index. The leaf is the entry's own hash.
CREATE TABLE journal_leaves (
 tenant_id text NOT NULL,leaf_index bigint NOT NULL CHECK(leaf_index>=0),
 event_id text NOT NULL,stream_id text NOT NULL,stream_sequence bigint NOT NULL CHECK(stream_sequence>0),
 entry_hash text NOT NULL CHECK(entry_hash ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY(tenant_id,leaf_index),UNIQUE(tenant_id,event_id),UNIQUE(tenant_id,stream_id,stream_sequence),
 FOREIGN KEY(tenant_id,event_id) REFERENCES journal_events(tenant_id,id)
);

-- The hash of every complete subtree above the leaves: the node at a level and index covers leaves
-- index*2^level up to (index+1)*2^level. A complete subtree never changes.
CREATE TABLE journal_tree_nodes (
 tenant_id text NOT NULL REFERENCES tenants(id),
 level smallint NOT NULL CHECK(level BETWEEN 1 AND 62),node_index bigint NOT NULL CHECK(node_index>=0),
 hash text NOT NULL CHECK(hash ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY(tenant_id,level,node_index)
);

-- A signed checkpoint: the note exactly as signed, and what it states.
CREATE TABLE journal_checkpoints (
 id text PRIMARY KEY,tenant_id text NOT NULL REFERENCES tenants(id),
 tree_size bigint NOT NULL CHECK(tree_size>0),
 root_hash text NOT NULL CHECK(root_hash ~ '^[a-f0-9]{64}$'),
 origin text NOT NULL CHECK(length(origin) BETWEEN 1 AND 255),
 note text NOT NULL CHECK(length(note) BETWEEN 1 AND 4000),
 signed_at timestamptz NOT NULL,
 public_key text NOT NULL CHECK(public_key ~ '^[A-Za-z0-9+/]{43}=$'),
 cause text NOT NULL CHECK(cause IN ('interval','export','idle')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(tenant_id,id)
);
CREATE INDEX journal_checkpoints_by_size ON journal_checkpoints(tenant_id,tree_size,signed_at,id);

-- The sending queue: a time-stamp to ask for, or a post to the organization's webhook, leased like the notices.
CREATE TABLE journal_checkpoint_deliveries (
 tenant_id text NOT NULL,checkpoint_id text NOT NULL,
 channel text NOT NULL CHECK(channel IN ('timestamp','webhook')),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','leased','done')),
 available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 generation bigint NOT NULL DEFAULT 0,lease_owner text,lease_until timestamptz,
 PRIMARY KEY(tenant_id,checkpoint_id,channel),
 FOREIGN KEY(tenant_id,checkpoint_id) REFERENCES journal_checkpoints(tenant_id,id)
);
CREATE INDEX journal_checkpoint_deliveries_ready ON journal_checkpoint_deliveries(available_at) WHERE state<>'done';

-- Each attempt: when, how it went, and for a time-stamp that was kept the authority's answer byte for byte.
CREATE TABLE journal_checkpoint_attempts (
 id text PRIMARY KEY,tenant_id text NOT NULL,checkpoint_id text NOT NULL,
 channel text NOT NULL CHECK(channel IN ('timestamp','webhook')),
 attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 5),
 attempted_at timestamptz NOT NULL,
 outcome text NOT NULL CHECK(outcome IN ('kept','sent','failed','given_up')),
 reason text CHECK(reason IS NULL OR length(reason) BETWEEN 1 AND 300),
 authority text CHECK(authority IS NULL OR length(authority) BETWEEN 1 AND 2000),
 response bytea CHECK(response IS NULL OR octet_length(response) BETWEEN 1 AND 65536),
 CHECK((outcome IN ('kept','sent'))=(reason IS NULL)),
 CHECK((outcome='kept')=(response IS NOT NULL)),
 CHECK(outcome<>'kept' OR (channel='timestamp' AND authority IS NOT NULL)),
 CHECK(outcome<>'sent' OR channel='webhook'),
 UNIQUE(tenant_id,checkpoint_id,channel,attempt),
 FOREIGN KEY(tenant_id,checkpoint_id) REFERENCES journal_checkpoints(tenant_id,id)
);

-- Each refusal to add a stream's entries to the tree, or to sign: once per cause.
CREATE TABLE journal_tree_problems (
 id text PRIMARY KEY,tenant_id text NOT NULL REFERENCES tenants(id),
 key text NOT NULL CHECK(length(key) BETWEEN 1 AND 400),
 kind text NOT NULL CHECK(kind IN ('stream','tree','origin')),
 detail jsonb NOT NULL CHECK(jsonb_typeof(detail)='object' AND octet_length(detail::text)<=4096),
 found_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(tenant_id,key)
);

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['journal_trees','journal_checkpoint_requests','journal_leaves','journal_tree_nodes',
  'journal_checkpoints','journal_checkpoint_deliveries','journal_checkpoint_attempts','journal_tree_problems'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY tenant_scope ON %I USING(tenant_id=current_setting(''ledger.tenant_id'',true)) WITH CHECK(tenant_id=current_setting(''ledger.tenant_id'',true))',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['journal_leaves','journal_tree_nodes','journal_checkpoints','journal_checkpoint_attempts',
  'journal_tree_problems'] LOOP
  EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION ledger_forbid_history_mutation()',t);
 END LOOP;
END $$;
-- The API reads; only the workers write, but for an export's request for a checkpoint.
GRANT SELECT ON journal_trees,journal_checkpoint_requests,journal_leaves,journal_tree_nodes,journal_checkpoints,
 journal_checkpoint_deliveries,journal_checkpoint_attempts,journal_tree_problems TO ledger_app;
GRANT INSERT ON journal_checkpoint_requests TO ledger_app;
GRANT UPDATE(available_at,asked_from,lease_owner,lease_until) ON journal_trees TO ledger_worker;
GRANT DELETE ON journal_checkpoint_requests TO ledger_worker;
GRANT INSERT ON journal_leaves,journal_tree_nodes,journal_checkpoints,journal_checkpoint_deliveries,
 journal_checkpoint_attempts,journal_tree_problems TO ledger_worker;
GRANT UPDATE(state,available_at,lease_owner,lease_until) ON journal_checkpoint_deliveries TO ledger_worker;

-- Every organization has a tree row; one made after this migration gets its row, and its name, the first time a
-- worker looks. A pass is due at its time, or from asked_from when an export asked.
CREATE FUNCTION ledger_lease_journal_trees(p_owner text,p_limit integer,p_seconds integer)
RETURNS TABLE(tenant_id text,generation bigint,lease_owner text,worker_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
#variable_conflict use_column
BEGIN
 INSERT INTO journal_trees(tenant_id,journal_id)
  SELECT t.id,substr(replace(gen_random_uuid()::text,'-',''),1,16) FROM tenants t
  WHERE NOT EXISTS(SELECT 1 FROM journal_trees s WHERE s.tenant_id=t.id) ON CONFLICT DO NOTHING;
 RETURN QUERY WITH candidates AS (
 SELECT s.tenant_id FROM journal_trees s
 WHERE (s.lease_until IS NULL AND (s.available_at<=clock_timestamp() OR s.asked_from<=clock_timestamp()
   AND EXISTS(SELECT 1 FROM journal_checkpoint_requests r WHERE r.tenant_id=s.tenant_id))
  OR s.lease_until<clock_timestamp())
 AND EXISTS(SELECT 1 FROM principals p WHERE p.tenant_id=s.tenant_id AND p.kind='worker' AND p.active)
 ORDER BY s.available_at,s.tenant_id FOR UPDATE SKIP LOCKED LIMIT LEAST(GREATEST(p_limit,1),100)
), leased AS (
 UPDATE journal_trees s SET lease_owner=p_owner,
  lease_until=clock_timestamp()+make_interval(secs=>LEAST(GREATEST(p_seconds,1),300)),generation=s.generation+1
 FROM candidates c WHERE s.tenant_id=c.tenant_id
 RETURNING s.tenant_id,s.generation,s.lease_owner
)
SELECT l.tenant_id,l.generation,l.lease_owner,p.id FROM leased l
 JOIN LATERAL(SELECT principal.id FROM principals principal WHERE principal.tenant_id=l.tenant_id
  AND principal.kind='worker' AND principal.active ORDER BY principal.id LIMIT 1)p ON true;
END $$;
REVOKE ALL ON FUNCTION ledger_lease_journal_trees(text,integer,integer) FROM PUBLIC,ledger_app;
GRANT EXECUTE ON FUNCTION ledger_lease_journal_trees(text,integer,integer) TO ledger_worker;

CREATE FUNCTION ledger_lease_checkpoint_deliveries(p_owner text,p_limit integer,p_seconds integer)
RETURNS TABLE(tenant_id text,checkpoint_id text,channel text,generation bigint,lease_owner text,worker_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
#variable_conflict use_column
BEGIN RETURN QUERY WITH candidates AS (
 SELECT d.tenant_id,d.checkpoint_id,d.channel FROM journal_checkpoint_deliveries d
 WHERE (d.state='pending' AND d.available_at<=clock_timestamp() OR d.state='leased' AND d.lease_until<clock_timestamp())
 AND EXISTS(SELECT 1 FROM principals p WHERE p.tenant_id=d.tenant_id AND p.kind='worker' AND p.active)
 ORDER BY d.available_at,d.checkpoint_id FOR UPDATE SKIP LOCKED LIMIT LEAST(GREATEST(p_limit,1),100)
), leased AS (
 UPDATE journal_checkpoint_deliveries d SET state='leased',lease_owner=p_owner,
  lease_until=clock_timestamp()+make_interval(secs=>LEAST(GREATEST(p_seconds,1),300)),generation=d.generation+1
 FROM candidates c WHERE d.tenant_id=c.tenant_id AND d.checkpoint_id=c.checkpoint_id AND d.channel=c.channel
 RETURNING d.tenant_id,d.checkpoint_id,d.channel,d.generation,d.lease_owner
)
SELECT l.tenant_id,l.checkpoint_id,l.channel,l.generation,l.lease_owner,p.id FROM leased l
 JOIN LATERAL(SELECT principal.id FROM principals principal WHERE principal.tenant_id=l.tenant_id
  AND principal.kind='worker' AND principal.active ORDER BY principal.id LIMIT 1)p ON true;
END $$;
REVOKE ALL ON FUNCTION ledger_lease_checkpoint_deliveries(text,integer,integer) FROM PUBLIC,ledger_app;
GRANT EXECUTE ON FUNCTION ledger_lease_checkpoint_deliveries(text,integer,integer) TO ledger_worker;

-- The queue figures of migration 0093, with the two queues of checkpoints added. A journal is ready for its pass
-- when its next one is due, or sooner when an export asked for a checkpoint.
CREATE OR REPLACE FUNCTION ledger_queue_figures()
RETURNS TABLE(queue text,ready bigint,leased bigint,oldest_ready_seconds double precision)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 WITH items(queue,state,ready_since,lease_until) AS (
  SELECT 'projection',state,available_at,lease_until FROM work_items WHERE state IN ('pending','leased')
  UNION ALL
  SELECT 'rule_selection',state,GREATEST(available_at,due_at),lease_until FROM selection_work
   WHERE state IN ('pending','leased')
  UNION ALL
  SELECT 'evaluation_deadline',state,available_at,lease_until FROM evaluation_deadlines
   WHERE state IN ('pending','leased')
  UNION ALL
  SELECT 'rule_evaluation',state,GREATEST(available_at,due_at),lease_until FROM rule_evaluation_work
   WHERE state IN ('pending','leased')
  UNION ALL
  SELECT 'notice_delivery',state,available_at,lease_until FROM notice_deliveries WHERE state IN ('pending','leased')
  UNION ALL
  SELECT 'notice_schedule',CASE WHEN lease_until IS NULL THEN 'pending' ELSE 'leased' END,available_at,lease_until
   FROM notice_schedules
  UNION ALL
  SELECT 'program_read',CASE WHEN s.lease_until IS NULL THEN 'pending' ELSE 'leased' END,s.available_at,s.lease_until
   FROM program_operator_schedules s
   JOIN program_operators o ON o.tenant_id=s.tenant_id AND o.id=s.operator_id AND o.removed_at IS NULL
  UNION ALL
  SELECT 'journal_checkpoint',CASE WHEN j.lease_until IS NULL THEN 'pending' ELSE 'leased' END,
   CASE WHEN EXISTS(SELECT 1 FROM journal_checkpoint_requests r WHERE r.tenant_id=j.tenant_id)
    THEN LEAST(j.available_at,j.asked_from) ELSE j.available_at END,j.lease_until
   FROM journal_trees j
  UNION ALL
  SELECT 'checkpoint_delivery',state,available_at,lease_until FROM journal_checkpoint_deliveries
   WHERE state IN ('pending','leased')
 ), classed AS (
  SELECT queue,
   CASE WHEN state='leased' AND lease_until>=now() THEN 'leased'
    WHEN state='leased' THEN 'ready'
    WHEN ready_since<=now() THEN 'ready' END AS class,
   CASE WHEN state='leased' THEN lease_until ELSE ready_since END AS since
  FROM items
 )
 SELECT q.queue,
  count(*) FILTER (WHERE c.class='ready'),
  count(*) FILTER (WHERE c.class='leased'),
  COALESCE(EXTRACT(EPOCH FROM now()-min(c.since) FILTER (WHERE c.class='ready'))::double precision,0)
 FROM unnest(ARRAY['projection','rule_selection','evaluation_deadline','rule_evaluation','notice_delivery',
  'notice_schedule','program_read','journal_checkpoint','checkpoint_delivery']) AS q(queue)
 LEFT JOIN classed c ON c.queue=q.queue
 GROUP BY q.queue ORDER BY q.queue;
$$;
REVOKE ALL ON FUNCTION ledger_queue_figures() FROM PUBLIC,ledger_app;
GRANT EXECUTE ON FUNCTION ledger_queue_figures() TO ledger_worker;

-- An organization may have its checkpoints posted to its webhook too; off unless an administrator asks.
ALTER TABLE notice_webhooks ADD COLUMN checkpoints boolean NOT NULL DEFAULT false;
GRANT SELECT(checkpoints) ON notice_webhooks TO ledger_app;

-- Every export says inside itself where its checkpoint stands, so each format has a new version name. Rows of the
-- names issued before stay as they are.
ALTER TABLE finding_packet_records DROP CONSTRAINT finding_packet_records_format_check;
ALTER TABLE finding_packet_records ADD CONSTRAINT finding_packet_records_format_check
 CHECK(format IN ('ledger.finding-packet.1','ledger.finding-packet.2','ledger.finding-packet.3'));
ALTER TABLE record_productions DROP CONSTRAINT record_productions_format_check;
ALTER TABLE record_productions ADD CONSTRAINT record_productions_format_check
 CHECK(format IN ('ledger.record-production.1','ledger.record-production.2'));
ALTER TABLE export_records DROP CONSTRAINT exports_format_target;
ALTER TABLE export_records ADD CONSTRAINT exports_format_target CHECK(
 (format IN ('ledger.decision-evidence.1','ledger.flight-evidence.2','ledger.flight-evidence.3')
  AND flight_id IS NOT NULL AND subject_id IS NULL)
 OR (format IN ('ledger.subject-evidence.2','ledger.subject-evidence.3') AND subject_id IS NOT NULL AND flight_id IS NULL)
);
ALTER TABLE sms_exports DROP CONSTRAINT sms_exports_format_check;
ALTER TABLE sms_exports ADD CONSTRAINT sms_exports_format_check
 CHECK(format IN ('ledger.sms-export.1','ledger.sms-export.2'));
