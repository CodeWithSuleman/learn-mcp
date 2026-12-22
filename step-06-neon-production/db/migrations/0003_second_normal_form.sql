-- 0003_second_normal_form: every non-key column depends on the WHOLE key (2NF).
--
-- The rule: the table is in 1NF, and no non-key column depends on only part
-- of a composite key. (A table with a one-column key is in 2NF for free.)
--
-- What breaks it in staging.sales_1nf, whose key is (order_number, product_name):
-- - order_date, customer_name, customer_email and customer_city depend on
--   order_number alone: every line of one order repeats them.
-- - product_category depends on product_name alone: every sale of a product
--   repeats it.
-- - Only unit_price and quantity depend on the whole key: how many of this
--   product were sold on this order, and at what price.
--
-- The fix: split the table along those dependencies. Order facts go to
-- orders_2nf (key: order_number), product facts to products_2nf (key:
-- product_name), and only the facts about one product on one order stay in
-- order_lines_2nf (key: order_number, product_name).

-- Step 1: data fixes, confirmed with Stockroom.
-- Splitting forces one value per order and one per product, so the sheet's
-- contradictions must be settled first. These are business decisions, not
-- guesses, so they are written down here where everyone can see them. The
-- raw spreadsheet in staging.flat_sales keeps the original values.

-- Al-Madina Store moved from Lahore to Rawalpindi on 1 July 2026. Some rows
-- after that date still said Lahore (7 orders even disagreed with themselves).
UPDATE staging.sales_1nf
   SET customer_city = CASE WHEN order_date >= DATE '2026-07-01' THEN 'Rawalpindi' ELSE 'Lahore' END
 WHERE customer_name = 'Al-Madina Store';

-- One Karachi Foods order had a typo in the email.
UPDATE staging.sales_1nf
   SET customer_email = 'orders@karachifoods.pk'
 WHERE customer_name = 'Karachi Foods' AND customer_email = 'order@karachifoods.pk';

-- "Oil" on two rows was meant to be the "Edible Oil" category.
UPDATE staging.sales_1nf
   SET product_category = 'Edible Oil'
 WHERE product_category = 'Oil';

-- Step 2: the 2NF tables.

CREATE TABLE staging.orders_2nf (
  order_number   text PRIMARY KEY,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL
);

CREATE TABLE staging.products_2nf (
  product_name     text PRIMARY KEY,
  product_category text NOT NULL
);

CREATE TABLE staging.order_lines_2nf (
  order_number text          NOT NULL REFERENCES staging.orders_2nf (order_number),
  product_name text          NOT NULL REFERENCES staging.products_2nf (product_name),
  unit_price   numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_number, product_name)
);

-- DISTINCT gives one row per order and per product. If any order (or
-- product) still had two different values, DISTINCT would give two rows
-- with the same key, the primary key would refuse the second, and the whole
-- migration would roll back. So these inserts also prove the fixes worked.
INSERT INTO staging.orders_2nf
SELECT DISTINCT order_number, order_date, customer_name, customer_email, customer_city
  FROM staging.sales_1nf;

INSERT INTO staging.products_2nf
SELECT DISTINCT product_name, product_category
  FROM staging.sales_1nf;

INSERT INTO staging.order_lines_2nf
SELECT order_number, product_name, unit_price, quantity
  FROM staging.sales_1nf;
