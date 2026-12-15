-- No historical costs are inferred from mutable catalog prices.
ALTER TABLE "inventory_movements" DROP CONSTRAINT "inventory_movements_acquisition_cost_valid";
--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_acquisition_cost_valid" CHECK ("inventory_movements"."acquisition_unit_cost" IS NULL OR ("inventory_movements"."kind" IN ('receipt', 'opening') AND "inventory_movements"."acquisition_unit_cost" >= 0 AND "inventory_movements"."acquisition_unit_cost" < 'Infinity'::numeric));
--> statement-breakpoint
CREATE FUNCTION catalyst_reviewed_opening_cost_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE layer jsonb;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.kind = 'opening' AND OLD.acquisition_unit_cost IS NOT NULL THEN
    RAISE EXCEPTION 'Reviewed opening stock costs are immutable; record a reviewed correction movement instead';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.kind = 'opening' AND NEW.acquisition_unit_cost IS NOT NULL THEN
    IF NEW.quantity <= 0 OR NEW.actor_user_id IS NULL OR NEW.cost_allocations IS NULL
       OR jsonb_typeof(NEW.cost_allocations) <> 'array' OR jsonb_array_length(NEW.cost_allocations) <> 1 THEN
      RAISE EXCEPTION 'Reviewed opening stock requires a positive quantity, reviewer and one source cost layer';
    END IF;
    layer := NEW.cost_allocations->0;
    IF layer->>'source' IS DISTINCT FROM 'reviewed_opening'
       OR layer->>'sourceMovementId' IS DISTINCT FROM NEW.id
       OR layer->>'layerId' IS DISTINCT FROM NEW.id || ':0'
       OR layer->>'acquiredAt' IS DISTINCT FROM NEW.created_at
       OR (layer->>'quantity')::double precision IS DISTINCT FROM NEW.quantity
       OR (layer->>'unitCost')::numeric IS DISTINCT FROM NEW.acquisition_unit_cost THEN
      RAISE EXCEPTION 'Reviewed opening cost layer must match its original quantity, cost and source movement';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER inventory_reviewed_opening_cost_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION catalyst_reviewed_opening_cost_guard();
