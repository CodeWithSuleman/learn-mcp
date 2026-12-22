-- 0002_first_normal_form: one value in every cell (1NF).
--
-- The rule: every column holds one atomic value, of one type, and every row
-- can be told apart by a key. No lists in a cell, no repeating groups.
--
-- What breaks it in staging.flat_sales:
-- - product_name, product_category, unit_price and quantity hold lists on 4
--   rows, for example 'Sugar 1kg, Black Tea 950g' with quantity '20, 5'.
-- - unit_price and quantity are text, so '20, 5' is a legal value and
--   nothing stops 'twenty'.
-- - Nothing but row_no (a spreadsheet row number) identifies a sale line.
--
-- The fix: one row per product per order, with real types, and a real key:
-- (order_number, product_name). Each product appears once per order.

CREATE TABLE staging.sales_1nf (
  order_number     text          NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity         integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_number, product_name)
);

-- Split each list cell into rows. unnest() with several arrays walks them
-- side by side, so the 2nd product gets the 2nd category, price and quantity.
INSERT INTO staging.sales_1nf
SELECT f.order_number,
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.customer_city,
       trim(x.product),
       trim(x.category),
       trim(x.price)::numeric(12,2),
       trim(x.qty)::integer
  FROM staging.flat_sales AS f,
       unnest(string_to_array(f.product_name, ','),
              string_to_array(f.product_category, ','),
              string_to_array(f.unit_price, ','),
              string_to_array(f.quantity, ',')) AS x(product, category, price, qty);

-- A list cell with a different number of items in each column would have
-- produced a NULL above, and NOT NULL would already have stopped the
-- migration. The key (order_number, product_name) also stopped any order
-- that named the same product twice.
