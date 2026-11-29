-- A target and an alert level an organization sets for an indicator (docs/design/indicator-levels.md).

-- One setting of an indicator's levels, in force from a day in the organization's time zone. Never changed: a
-- correction is another row for the same day, and the row recorded later is the one in force.
CREATE TABLE indicator_levels (
 id text PRIMARY KEY,tenant_id text NOT NULL REFERENCES tenants(id),
 definition_id text NOT NULL CHECK(length(definition_id) BETWEEN 1 AND 200),
 definition_version integer NOT NULL CHECK(definition_version>0),
 in_force_from date NOT NULL CHECK(isfinite(in_force_from)),
 target text CHECK(target IS NULL OR target ~ '^(0|[1-9][0-9]{0,17})(\.[0-9]{1,12})?$'),
 alert_level text CHECK(alert_level IS NULL OR alert_level ~ '^(0|[1-9][0-9]{0,17})(\.[0-9]{1,12})?$'),
 least_exposure text CHECK(least_exposure IS NULL OR least_exposure ~ '^(0|[1-9][0-9]{0,17})(\.[0-9]{1,12})?$'),
 worse text NOT NULL CHECK(worse IN ('higher','lower')),
 unit_per integer NOT NULL CHECK(unit_per>0),
 unit_label text NOT NULL CHECK(length(unit_label) BETWEEN 1 AND 100),
 exposure_unit text NOT NULL CHECK(length(exposure_unit) BETWEEN 1 AND 100),
 tell text[] NOT NULL DEFAULT '{}' CHECK(cardinality(tell)<=20),
 reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 1000 AND reason ~ '\S'),
 actor_id text NOT NULL,recorded_at timestamptz NOT NULL CHECK(isfinite(recorded_at)),
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,id) REFERENCES journal_events(tenant_id,id),
 FOREIGN KEY(tenant_id,actor_id) REFERENCES principals(tenant_id,id)
);
CREATE INDEX indicator_levels_in_force ON indicator_levels
 (tenant_id,definition_id,definition_version,in_force_from DESC,recorded_at DESC,id DESC);

-- What one recorded result was compared with when it was recorded, and what the comparison said. Written once, in
-- the transaction that records the result, and only when levels were in force for the result's window.
CREATE TABLE indicator_level_comparisons (
 result_id text PRIMARY KEY,tenant_id text NOT NULL,levels_id text NOT NULL,
 definition_id text NOT NULL,definition_version integer NOT NULL CHECK(definition_version>0),
 outcome text NOT NULL CHECK(outcome IN ('within','at_or_beyond_alert','not_compared')),
 not_compared text CHECK(not_compared IN ('insufficient','conflicting','below_least_exposure','no_alert_level')),
 target text CHECK(target IN ('better','at','beyond')),
 compared_at timestamptz NOT NULL CHECK(isfinite(compared_at)),
 CHECK((outcome='not_compared')=(not_compared IS NOT NULL)),
 UNIQUE(tenant_id,result_id),
 FOREIGN KEY(tenant_id,result_id) REFERENCES control_indicator_results(tenant_id,id),
 FOREIGN KEY(tenant_id,levels_id) REFERENCES indicator_levels(tenant_id,id)
);
CREATE INDEX indicator_level_comparisons_order ON indicator_level_comparisons
 (tenant_id,definition_id,definition_version,compared_at DESC,result_id DESC);

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['indicator_levels','indicator_level_comparisons'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY tenant_scope ON %I USING(tenant_id=current_setting(''ledger.tenant_id'',true)) WITH CHECK(tenant_id=current_setting(''ledger.tenant_id'',true))',t);
 EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION ledger_forbid_history_mutation()',t);
 EXECUTE format('GRANT SELECT,INSERT ON %I TO ledger_app',t);
 END LOOP;
END $$;

-- A notice that a result is at or beyond its alert level. The check on a notice's kind is restated as migration 0097
-- leaves it (0090's kinds and 'published_text'), with that one kind added, and a person may turn the kind off like
-- the others.
ALTER TABLE notices DROP CONSTRAINT notices_kind_check;
ALTER TABLE notices ADD CONSTRAINT notices_kind_check
 CHECK(kind IN ('assigned','due','overdue','acknowledgement','digest','published_text','indicator_level'));
ALTER TABLE notice_settings ADD COLUMN indicator_level boolean NOT NULL DEFAULT true;
