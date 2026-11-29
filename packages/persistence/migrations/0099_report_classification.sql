-- Classifying safety reports, and an organization's own questions on the report form
-- (docs/design/report-classification.md). A report form is a safety record of kind 'report_form', adopted with the
-- signed decision 'report-form.adopt'. A classification is a record of its own beside the report, whose content the
-- API's role cannot select. No existing row changes.

-- The kinds of safety record, restated as migration 0085 leaves them, with 'report_form' added.
ALTER TABLE sms_records DROP CONSTRAINT sms_records_kind_check;
ALTER TABLE sms_records ADD CONSTRAINT sms_records_kind_check CHECK(kind IN
 ('hazard','risk_matrix','document','report','control','assurance','change','investigation','action','audit',
  'training','indicator','review','report_form'));

-- The check on a decision's target, restated as migration 0096 leaves it (0085's kinds and 'action.check'), with
-- 'report-form.adopt' added.
ALTER TABLE decisions DROP CONSTRAINT decisions_target;
ALTER TABLE decisions ADD CONSTRAINT decisions_target CHECK(
 (flight_id IS NOT NULL AND subject_id IS NULL AND adoption_id IS NULL AND accepted_revision IS NULL AND record IS NULL)
 OR (flight_id IS NULL AND subject_id IS NOT NULL AND adoption_id IS NOT NULL AND accepted_revision IS NOT NULL
  AND accepted_revision>0 AND record IS NOT NULL AND jsonb_typeof(record)='object' AND kind='adoption.review')
 OR (flight_id IS NULL AND subject_id IS NOT NULL AND adoption_id IS NULL AND accepted_revision IS NOT NULL
  AND accepted_revision>0 AND record IS NOT NULL AND jsonb_typeof(record)='object'
  AND kind IN ('risk.assess','risk.accept','matrix.adopt','document.adopt','document.review','document.issue',
   'document.distribute','document.withdraw','document.periodic-review','assurance.sign','action.close',
   'action.check','report-form.adopt','record.close','record.reopen')
  AND record->>'version' IS NOT DISTINCT FROM 'sms.decision.1'
  AND record->>'subjectId' IS NOT DISTINCT FROM subject_id
  AND record->>'kind' IS NOT DISTINCT FROM kind)
);

-- One classification record of a safety report. Never changed: changing a classification is another row, and the row
-- with the highest sequence is the report's classification. What it names (content) is restricted like the report's
-- own content; the salt makes content_digest a commitment, so the digest the journal holds cannot confirm a guess.
-- That a report was classified, by whom and when, and whether the record names any classification, is not restricted.
CREATE TABLE safety_report_classifications (
 id text PRIMARY KEY,tenant_id text NOT NULL,record_id text NOT NULL,
 confidentiality text NOT NULL DEFAULT 'safety_report' CHECK(confidentiality='safety_report'),
 sequence integer NOT NULL CHECK(sequence>0),
 names_any boolean NOT NULL,
 salt text NOT NULL CHECK(salt ~ '^[a-f0-9]{64}$'),
 content jsonb NOT NULL CHECK(jsonb_typeof(content)='object' AND jsonb_typeof(content->'classifications')='array'),
 content_canonical text NOT NULL,content_digest text NOT NULL CHECK(content_digest ~ '^[a-f0-9]{64}$'),
 actor_id text NOT NULL,recorded_at timestamptz NOT NULL CHECK(isfinite(recorded_at)),
 CHECK(content_canonical::jsonb=jsonb_build_object('salt',salt,'recordId',record_id,'sequence',sequence,'content',content)
  AND content_digest=encode(sha256(convert_to(content_canonical,'UTF8')),'hex')),
 CHECK(names_any=(jsonb_array_length(content->'classifications')>0)),
 -- The first record on a report names at least one classification; only a later one withdraws.
 CHECK(sequence>1 OR names_any),
 UNIQUE(tenant_id,id),UNIQUE(tenant_id,record_id,sequence),
 FOREIGN KEY(tenant_id,id) REFERENCES journal_events(tenant_id,id),
 -- Only a record whose content is a safety report's: sms_records ties that confidentiality to the kind 'report'.
 FOREIGN KEY(tenant_id,record_id,confidentiality) REFERENCES sms_records(tenant_id,id,confidentiality),
 FOREIGN KEY(tenant_id,actor_id) REFERENCES principals(tenant_id,id)
);
ALTER TABLE safety_report_classifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON safety_report_classifications
 USING(tenant_id=current_setting('ledger.tenant_id',true))
 WITH CHECK(tenant_id=current_setting('ledger.tenant_id',true));
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON safety_report_classifications
 FOR EACH ROW EXECUTE FUNCTION ledger_forbid_history_mutation();
GRANT INSERT ON safety_report_classifications TO ledger_app;
GRANT SELECT(id,tenant_id,record_id,confidentiality,sequence,names_any,content_digest,actor_id,recorded_at)
 ON safety_report_classifications TO ledger_app;

-- A reading of a classification record is retained like a reading of a report's content: exactly one of an
-- attachment, a record version or a classification.
ALTER TABLE sms_restricted_disclosures ADD COLUMN classification_id text;
ALTER TABLE sms_restricted_disclosures DROP CONSTRAINT sms_restricted_disclosure_target;
ALTER TABLE sms_restricted_disclosures ADD CONSTRAINT sms_restricted_disclosure_target
 CHECK((attachment_id IS NOT NULL)::int+(record_version_id IS NOT NULL)::int+(classification_id IS NOT NULL)::int=1);
ALTER TABLE sms_restricted_disclosures ADD CONSTRAINT sms_restricted_disclosure_classification
 FOREIGN KEY(tenant_id,classification_id) REFERENCES safety_report_classifications(tenant_id,id);

-- Each reading of the counts of reports by classification: who, when and the months read. Written only by the
-- function below; the API's role holds no grant on it.
CREATE TABLE safety_report_count_reads (
 id text PRIMARY KEY,tenant_id text NOT NULL REFERENCES tenants(id),principal_id text NOT NULL,
 capability text NOT NULL,first_month date NOT NULL,last_month date NOT NULL CHECK(last_month>=first_month),
 read_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant_id,principal_id) REFERENCES principals(tenant_id,id)
);
ALTER TABLE safety_report_count_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON safety_report_count_reads
 USING(tenant_id=current_setting('ledger.tenant_id',true))
 WITH CHECK(tenant_id=current_setting('ledger.tenant_id',true));
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON safety_report_count_reads
 FOR EACH ROW EXECUTE FUNCTION ledger_forbid_history_mutation();

-- The only way ledger_app reads what a report is classified as: checks the organization, that the caller is an
-- active person holding sms:report:read, and retains one disclosure per classification record shown.
CREATE FUNCTION ledger_report_classifications(p_record_id text)
RETURNS TABLE(id text,sequence integer,content jsonb,content_digest text,actor_id text,recorded_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
#variable_conflict use_column
DECLARE
 scope_tenant text:=current_setting('ledger.tenant_id',true);
 caller text:=current_setting('ledger.principal_id',true);
BEGIN
 IF NOT EXISTS(SELECT 1 FROM principals p WHERE p.tenant_id=scope_tenant AND p.id=caller AND p.active
  AND p.kind='human' AND 'sms:report:read'=ANY(p.capabilities)) THEN
  RAISE EXCEPTION 'a report''s classification needs sms:report:read' USING ERRCODE='42501';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM sms_records r WHERE r.tenant_id=scope_tenant AND r.id=p_record_id
  AND r.kind='report') THEN
  RETURN;
 END IF;
 INSERT INTO sms_restricted_disclosures(id,tenant_id,principal_id,classification_id,capability)
  SELECT gen_random_uuid()::text,scope_tenant,caller,c.id,'sms:report:read' FROM safety_report_classifications c
  WHERE c.tenant_id=scope_tenant AND c.record_id=p_record_id;
 RETURN QUERY SELECT c.id,c.sequence,c.content,c.content_digest,c.actor_id,c.recorded_at
  FROM safety_report_classifications c
  WHERE c.tenant_id=scope_tenant AND c.record_id=p_record_id ORDER BY c.sequence DESC;
END $$;
REVOKE ALL ON FUNCTION ledger_report_classifications(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_report_classifications(text) TO ledger_app;

-- The only way ledger_app counts reports by classification. For each month from p_first to p_last (the first day of
-- each), in the zone given, by when each report was received: one row with the number of reports (classification
-- NULL, unclassified false), one with the number no classification marks (classification NULL, unclassified true),
-- and one per classification naming a report by its latest record. It checks the organization and that the caller is
-- an active person holding sms:report:read, and retains the reading.
CREATE FUNCTION ledger_safety_report_counts(p_first date,p_last date,p_zone text)
RETURNS TABLE(month date,classification text,unclassified boolean,reports integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
#variable_conflict use_column
DECLARE
 scope_tenant text:=current_setting('ledger.tenant_id',true);
 caller text:=current_setting('ledger.principal_id',true);
BEGIN
 IF NOT EXISTS(SELECT 1 FROM principals p WHERE p.tenant_id=scope_tenant AND p.id=caller AND p.active
  AND p.kind='human' AND 'sms:report:read'=ANY(p.capabilities)) THEN
  RAISE EXCEPTION 'counts of reports by classification need sms:report:read' USING ERRCODE='42501';
 END IF;
 IF p_first IS NULL OR p_last IS NULL OR p_last<p_first OR p_last>p_first+interval '50 years' THEN
  RAISE EXCEPTION 'the months counted are not a period' USING ERRCODE='22023';
 END IF;
 INSERT INTO safety_report_count_reads(id,tenant_id,principal_id,capability,first_month,last_month)
  VALUES(gen_random_uuid()::text,scope_tenant,caller,'sms:report:read',
   date_trunc('month',p_first::timestamp)::date,date_trunc('month',p_last::timestamp)::date);
 RETURN QUERY
 WITH received AS (
  SELECT r.id,date_trunc('month',r.opened_at AT TIME ZONE p_zone)::date AS month FROM sms_records r
  WHERE r.tenant_id=scope_tenant AND r.kind='report'
   AND r.opened_at>=(date_trunc('month',p_first::timestamp)::timestamp AT TIME ZONE p_zone)
   AND r.opened_at<((date_trunc('month',p_last::timestamp)+interval '1 month')::timestamp AT TIME ZONE p_zone)
 ), latest AS (
  SELECT DISTINCT ON (c.record_id) c.record_id,c.names_any,c.content FROM safety_report_classifications c
  JOIN received v ON v.id=c.record_id
  WHERE c.tenant_id=scope_tenant ORDER BY c.record_id,c.sequence DESC
 )
 SELECT v.month,NULL::text,false,count(*)::integer FROM received v GROUP BY v.month
 UNION ALL
 SELECT v.month,NULL::text,true,count(*)::integer FROM received v LEFT JOIN latest l ON l.record_id=v.id
  WHERE l.record_id IS NULL OR NOT l.names_any GROUP BY v.month
 UNION ALL
 SELECT v.month,named.id,false,count(*)::integer FROM received v JOIN latest l ON l.record_id=v.id
  CROSS JOIN LATERAL (SELECT DISTINCT jsonb_array_elements_text(l.content->'classifications') AS id) named
  GROUP BY v.month,named.id;
END $$;
REVOKE ALL ON FUNCTION ledger_safety_report_counts(date,date,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_safety_report_counts(date,date,text) TO ledger_app;
