-- Best Offer amounts (auto-accept, auto-decline) are stored in dollars. Price drops (both markdown jobs, bulk and single
-- edits, sync pulls) left them unchanged, so they could end up above the price. A trigger covers every price writer,
-- including set-based updates.
-- Rule: only when the price goes DOWN, this write did not set the amounts itself, the stored amounts were valid for the
-- old price, and one of them is no longer below the new price. Then both scale with the price, so the organizer's
-- percentages hold. A price increase never touches them.
CREATE OR REPLACE FUNCTION fas_best_offer_follows_price_down() RETURNS trigger AS $$
DECLARE
  ratio numeric;
BEGIN
  IF NEW."price" IS NULL OR OLD."price" IS NULL OR NEW."price" <= 0 OR NEW."price" >= OLD."price" THEN
    RETURN NEW;
  END IF;
  IF NEW."bestOfferAutoAcceptAmt" IS DISTINCT FROM OLD."bestOfferAutoAcceptAmt"
     OR NEW."bestOfferMinimumAmt" IS DISTINCT FROM OLD."bestOfferMinimumAmt" THEN
    RETURN NEW;
  END IF;
  IF COALESCE(OLD."bestOfferAutoAcceptAmt" >= OLD."price"::numeric, false)
     OR COALESCE(OLD."bestOfferMinimumAmt" >= OLD."price"::numeric, false) THEN
    RETURN NEW;
  END IF;
  IF COALESCE(NEW."bestOfferAutoAcceptAmt" >= NEW."price"::numeric, false)
     OR COALESCE(NEW."bestOfferMinimumAmt" >= NEW."price"::numeric, false) THEN
    ratio := NEW."price"::numeric / OLD."price"::numeric;
    NEW."bestOfferAutoAcceptAmt" := round(OLD."bestOfferAutoAcceptAmt" * ratio, 2);
    NEW."bestOfferMinimumAmt" := round(OLD."bestOfferMinimumAmt" * ratio, 2);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "Item_best_offer_follows_price_down" ON "Item";
CREATE TRIGGER "Item_best_offer_follows_price_down"
  BEFORE UPDATE OF "price" ON "Item" FOR EACH ROW EXECUTE FUNCTION fas_best_offer_follows_price_down();
