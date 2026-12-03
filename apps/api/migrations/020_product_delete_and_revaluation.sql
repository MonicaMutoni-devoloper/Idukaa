-- Owner product corrections: remove a product from the catalogue, and revalue the stock on hand.
--
-- `products.active` already existed and is what deletion flips; no historical row is deleted, so
-- sales, purchases and movements that mention the product keep resolving its name and unit.
--
-- A cost correction is a `revaluation` movement: it moves NO units (qty 0) and carries the signed
-- RWF change to inventory value in `unit_cost`. It is not a purchase, not a sale and not a loss, so
-- reports show the corrected value without inventing goods or writing off stock. The quantity
-- check on stock_movements is relaxed only for that type.
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_type_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check CHECK (type IN (
  'opening','receipt','sale','sale_return','supplier_return',
  'damage','expiry','adjustment','count_correction','transfer_in','transfer_out','revaluation'));
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_qty_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_qty_check CHECK (qty <> 0 OR type = 'revaluation');
COMMENT ON COLUMN stock_movements.unit_cost IS
  'Cost per base unit this movement moved at; for a revaluation, the signed RWF change to inventory value.';

-- A removed product keeps its code in history (so old sales still read correctly) but must not block
-- re-adding the same product later. Uniqueness now applies to the ACTIVE catalogue only, and only
-- while two active rows exist; history may hold several removed rows with the same code.
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_shop_id_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS products_active_code_uq ON products (shop_id, code) WHERE active;
