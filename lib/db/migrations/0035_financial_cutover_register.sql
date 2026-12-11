CREATE TABLE financial_cutover_batches (
 id text PRIMARY KEY, workspace_key text NOT NULL, source_system text NOT NULL, batch_key text NOT NULL,
 cutover_date text NOT NULL, currency text NOT NULL DEFAULT 'USD', files jsonb NOT NULL, source_hashes jsonb NOT NULL,
 source_fingerprint text NOT NULL, graph jsonb NOT NULL, status text NOT NULL DEFAULT 'preview', revision integer NOT NULL DEFAULT 1,
 preview_fingerprint text NOT NULL, review_fingerprint text, mappings jsonb NOT NULL DEFAULT '[]', document_links jsonb NOT NULL DEFAULT '[]', target_snapshot jsonb NOT NULL DEFAULT '[]', review_note text,
 current_approval_id text, result jsonb, created_by text NOT NULL, created_at text NOT NULL, updated_at text NOT NULL, committed_at text,
 CONSTRAINT financial_cutover_batch_identity UNIQUE(source_system,batch_key),
 CONSTRAINT financial_cutover_batch_state CHECK(status IN ('preview','reviewed','approved','committed') AND revision>0 AND currency='USD' AND (status='committed')=(committed_at IS NOT NULL)),
 CHECK(source_fingerprint ~ '^[a-f0-9]{64}$' AND preview_fingerprint ~ '^[a-f0-9]{64}$' AND (review_fingerprint IS NULL OR review_fingerprint ~ '^[a-f0-9]{64}$')),
 CHECK(status NOT IN ('approved','committed') OR current_approval_id IS NOT NULL), CHECK(jsonb_typeof(graph)='object' AND jsonb_typeof(files)='object' AND octet_length(files::text)<=2200000), CHECK(cutover_date ~ '^\d{4}-\d{2}-\d{2}$')
);
--> statement-breakpoint
CREATE TABLE financial_cutover_approvals(id text PRIMARY KEY,batch_id text NOT NULL CONSTRAINT fca_batch_fk REFERENCES financial_cutover_batches(id) ON DELETE RESTRICT,fingerprint text NOT NULL,payload jsonb NOT NULL,approved_by text NOT NULL,approved_at text NOT NULL,CONSTRAINT financial_cutover_approval_identity UNIQUE(batch_id,fingerprint),UNIQUE(id,batch_id),CHECK(fingerprint ~ '^[a-f0-9]{64}$'));
--> statement-breakpoint
ALTER TABLE financial_cutover_batches ADD CONSTRAINT financial_cutover_current_approval_fk FOREIGN KEY(current_approval_id,id) REFERENCES financial_cutover_approvals(id,batch_id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE TABLE financial_cutover_documents(id text PRIMARY KEY,batch_id text NOT NULL CONSTRAINT fcd_batch_fk REFERENCES financial_cutover_batches(id) ON DELETE RESTRICT,source_system text NOT NULL,source_id text NOT NULL,direction text NOT NULL,source_party_id text NOT NULL,party_id text NOT NULL,source_data jsonb NOT NULL,created_at text NOT NULL,job_id text CONSTRAINT fcd_job_fk REFERENCES jobs(id) ON DELETE RESTRICT,gross_cents bigint NOT NULL,deposit_cents bigint NOT NULL,cash_cents bigint NOT NULL,credit_cents bigint NOT NULL,open_cents bigint NOT NULL,provider_key text,provider_realm_id text,provider_environment text,provider_entity_id text,
 CONSTRAINT financial_cutover_document_source UNIQUE(source_system,source_id),CONSTRAINT financial_cutover_document_provider UNIQUE(provider_key),CHECK(direction IN ('ar','ap')),CHECK(gross_cents BETWEEN 0 AND 9007199254740991 AND deposit_cents>=0 AND cash_cents>=0 AND credit_cents>=0 AND open_cents>=0 AND gross_cents::numeric=deposit_cents::numeric+cash_cents::numeric+credit_cents::numeric+open_cents::numeric));
--> statement-breakpoint
CREATE TABLE financial_cutover_settlements(id text PRIMARY KEY,batch_id text NOT NULL CONSTRAINT fcs_batch_fk REFERENCES financial_cutover_batches(id) ON DELETE RESTRICT,source_system text NOT NULL,source_id text NOT NULL,direction text NOT NULL,source_party_id text NOT NULL,party_id text NOT NULL,source_data jsonb NOT NULL,created_at text NOT NULL,kind text NOT NULL,total_cents bigint NOT NULL,CONSTRAINT financial_cutover_settlement_source UNIQUE(source_system,source_id),CHECK(direction IN ('ar','ap') AND kind IN ('deposit','cash_payment','credit') AND total_cents BETWEEN 1 AND 9007199254740991));
--> statement-breakpoint
CREATE TABLE financial_cutover_allocations(id text PRIMARY KEY,batch_id text NOT NULL CONSTRAINT fcl_batch_fk REFERENCES financial_cutover_batches(id) ON DELETE RESTRICT,source_system text NOT NULL,source_id text NOT NULL,document_id text NOT NULL CONSTRAINT fcl_document_fk REFERENCES financial_cutover_documents(id) ON DELETE RESTRICT,settlement_id text NOT NULL CONSTRAINT fcl_settlement_fk REFERENCES financial_cutover_settlements(id) ON DELETE RESTRICT,amount_cents bigint NOT NULL,created_at text NOT NULL,CONSTRAINT financial_cutover_allocation_source UNIQUE(source_system,source_id),CHECK(amount_cents BETWEEN 1 AND 9007199254740991));
--> statement-breakpoint
CREATE TABLE financial_cutover_reconciliations(id text PRIMARY KEY,batch_id text NOT NULL CONSTRAINT fcr_batch_fk REFERENCES financial_cutover_batches(id) ON DELETE RESTRICT,request_key text NOT NULL,kind text NOT NULL,payload jsonb NOT NULL,recorded_by text NOT NULL,recorded_at text NOT NULL,CONSTRAINT financial_cutover_reconciliation_request UNIQUE(batch_id,request_key),CHECK(kind IN ('reconciliation','owner_acceptance')));
--> statement-breakpoint
CREATE TABLE financial_cutover_opening_reviews(id text PRIMARY KEY,source_system text NOT NULL,batch_id text NOT NULL CONSTRAINT fco_batch_fk REFERENCES financial_cutover_batches(id) ON DELETE RESTRICT,source_stock_id text NOT NULL,opening_movement_id text NOT NULL CONSTRAINT fco_opening_fk REFERENCES inventory_movements(id) ON DELETE RESTRICT,fingerprint text NOT NULL,payload jsonb NOT NULL,reviewed_by text NOT NULL,reviewed_at text NOT NULL,movement_id text UNIQUE CONSTRAINT fco_movement_fk REFERENCES inventory_movements(id) ON DELETE RESTRICT,committed_by text,committed_at text,CONSTRAINT financial_cutover_opening_review_fingerprint UNIQUE(batch_id,fingerprint),CHECK((movement_id IS NULL)=(committed_at IS NULL) AND (committed_at IS NULL)=(committed_by IS NULL)));
--> statement-breakpoint
CREATE FUNCTION catalyst_financial_cutover_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Historical cutover evidence is immutable; preserve it and prepare a separately reviewed correction'; END $$;
--> statement-breakpoint
CREATE TRIGGER financial_cutover_approvals_immutable BEFORE UPDATE OR DELETE ON financial_cutover_approvals FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_immutable();
--> statement-breakpoint
CREATE TRIGGER financial_cutover_documents_immutable BEFORE UPDATE OR DELETE ON financial_cutover_documents FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_immutable();
--> statement-breakpoint
CREATE TRIGGER financial_cutover_settlements_immutable BEFORE UPDATE OR DELETE ON financial_cutover_settlements FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_immutable();
--> statement-breakpoint
CREATE TRIGGER financial_cutover_allocations_immutable BEFORE UPDATE OR DELETE ON financial_cutover_allocations FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_immutable();
--> statement-breakpoint
CREATE TRIGGER financial_cutover_reconciliations_immutable BEFORE UPDATE OR DELETE ON financial_cutover_reconciliations FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_immutable();
--> statement-breakpoint
CREATE FUNCTION catalyst_financial_cutover_batch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR OLD.status='committed' THEN RAISE EXCEPTION 'Retained cutover sources and committed snapshots cannot be removed or rewritten'; END IF;
 IF NEW.files IS DISTINCT FROM OLD.files OR NEW.source_hashes IS DISTINCT FROM OLD.source_hashes OR NEW.source_fingerprint IS DISTINCT FROM OLD.source_fingerprint OR NEW.source_system IS DISTINCT FROM OLD.source_system OR NEW.batch_key IS DISTINCT FROM OLD.batch_key OR NEW.cutover_date IS DISTINCT FROM OLD.cutover_date OR NEW.graph IS DISTINCT FROM OLD.graph OR NEW.preview_fingerprint IS DISTINCT FROM OLD.preview_fingerprint THEN RAISE EXCEPTION 'The original cutover packet is immutable'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER financial_cutover_batch_guard BEFORE UPDATE OR DELETE ON financial_cutover_batches FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_batch_guard();
--> statement-breakpoint
CREATE FUNCTION catalyst_financial_cutover_allocation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d financial_cutover_documents; s financial_cutover_settlements; used numeric;
BEGIN
 SELECT * INTO d FROM financial_cutover_documents WHERE id=NEW.document_id FOR UPDATE;
 SELECT * INTO s FROM financial_cutover_settlements WHERE id=NEW.settlement_id FOR UPDATE;
 IF d.id IS NULL OR s.id IS NULL OR d.batch_id<>NEW.batch_id OR s.batch_id<>NEW.batch_id OR d.source_system<>NEW.source_system OR s.source_system<>NEW.source_system OR d.direction<>s.direction OR d.source_party_id<>s.source_party_id OR d.party_id<>s.party_id THEN RAISE EXCEPTION 'Historical allocation must retain one source, batch, party and direction'; END IF;
 SELECT coalesce(sum(amount_cents),0) INTO used FROM financial_cutover_allocations WHERE settlement_id=s.id;
 IF used+NEW.amount_cents>s.total_cents THEN RAISE EXCEPTION 'Historical settlement overallocated'; END IF;
 SELECT coalesce(sum(amount_cents),0) INTO used FROM financial_cutover_allocations WHERE document_id=d.id;
 IF used+NEW.amount_cents>d.gross_cents-d.open_cents THEN RAISE EXCEPTION 'Historical document overallocated'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER financial_cutover_allocation_guard BEFORE INSERT ON financial_cutover_allocations FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_allocation_guard();

--> statement-breakpoint
CREATE FUNCTION catalyst_financial_cutover_provider_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_realm text; v_environment text; v_direction text; v_entity text;
BEGIN
 IF TG_TABLE_NAME='financial_cutover_documents' THEN
  v_realm:=NEW.provider_realm_id; v_environment:=NEW.provider_environment; v_direction:=NEW.direction; v_entity:=NEW.provider_entity_id;
  IF v_realm IS NULL AND v_environment IS NULL AND v_entity IS NULL AND NEW.provider_key IS NULL THEN RETURN NEW; END IF;
  IF v_realm IS NULL OR v_realm !~ '^[0-9]{1,30}$' OR v_environment IS NULL OR v_environment NOT IN ('sandbox','production') OR v_entity IS NULL OR v_entity !~ '^[1-9][0-9]{0,29}$' OR NEW.provider_key IS NULL THEN RAISE EXCEPTION 'Historical provider attribution requires an exact company, v_environment and v_entity identity'; END IF;
 ELSE
  IF NEW.entity_type NOT IN ('invoice','bill','vendor_bill') OR NEW.realm_id IS NULL OR NEW.environment IS NULL THEN RETURN NEW; END IF;
  v_realm:=NEW.realm_id; v_environment:=NEW.environment; v_direction:=CASE WHEN NEW.entity_type='invoice' THEN 'ar' ELSE 'ap' END; v_entity:=NEW.quickbooks_id;
 END IF;
 PERFORM pg_advisory_xact_lock(hashtext('financial-cutover-provider:'||v_environment||':'||v_realm||':'||v_direction||':'||v_entity));
 IF TG_TABLE_NAME='financial_cutover_documents' THEN
  IF EXISTS(SELECT 1 FROM quickbooks_entity_mappings q WHERE q.realm_id=v_realm AND q.environment=v_environment AND q.quickbooks_id=v_entity AND ((v_direction='ar' AND q.entity_type='invoice') OR (v_direction='ap' AND q.entity_type IN ('bill','vendor_bill')))) THEN RAISE EXCEPTION 'Provider document already belongs to a native Works mapping' USING ERRCODE='23505'; END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM financial_cutover_documents d WHERE d.provider_realm_id=v_realm AND d.provider_environment=v_environment AND d.provider_entity_id=v_entity AND d.direction=v_direction) THEN RAISE EXCEPTION 'Provider document already belongs to a read-only historical register' USING ERRCODE='23505'; END IF;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER financial_cutover_provider_guard BEFORE INSERT ON financial_cutover_documents FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_provider_guard();
--> statement-breakpoint
CREATE TRIGGER financial_cutover_native_provider_guard BEFORE INSERT OR UPDATE ON quickbooks_entity_mappings FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_provider_guard();
--> statement-breakpoint
CREATE FUNCTION catalyst_financial_cutover_opening_review_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR OLD.committed_at IS NOT NULL OR NEW.source_system IS DISTINCT FROM OLD.source_system OR NEW.batch_id IS DISTINCT FROM OLD.batch_id OR NEW.source_stock_id IS DISTINCT FROM OLD.source_stock_id OR NEW.opening_movement_id IS DISTINCT FROM OLD.opening_movement_id OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint OR NEW.payload IS DISTINCT FROM OLD.payload OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at OR NEW.movement_id IS NULL THEN RAISE EXCEPTION 'Opening-stock source review and confirmed cost history are immutable'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER financial_cutover_opening_review_guard BEFORE UPDATE OR DELETE ON financial_cutover_opening_reviews FOR EACH ROW EXECUTE FUNCTION catalyst_financial_cutover_opening_review_guard();
--> statement-breakpoint
CREATE UNIQUE INDEX financial_cutover_opening_movement_once ON financial_cutover_opening_reviews(opening_movement_id) WHERE movement_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX financial_cutover_opening_source_once ON financial_cutover_opening_reviews(source_system,source_stock_id) WHERE movement_id IS NOT NULL;
