-- 0004_third_normal_form: no non-key column depends on another non-key
-- column (3NF), and every row belongs to one company.
--
-- The rule: the table is in 2NF, and every non-key column depends on the
-- key, the whole key, and nothing but the key. No transitive dependencies
-- (key -> A -> B).
--
-- What breaks it in the 2NF tables:
-- - staging.orders_2nf: customer_email and customer_city depend on the
--   customer, not on the order (order_number -> customer -> city). That is
--   exactly how Al-Madina Store ended up with two cities: the city was
--   stored once per order instead of once per customer.
-- - staging.products_2nf: product_category is a plain name, so strictly it
--   does not break 3NF. We still give categories their own table, so each
--   category's name is stored once and every product must point at one that
--   exists. "Oil" next to "Edible Oil" can then never happen again.
--
-- The fix: customers and categories become tables of their own. The final
-- design is categories, customers, products, orders and order_items.
--
-- Every table also gets org_id, the company (tenant) from step 04's sign-in,
-- and the company is part of every key (book lesson 19.7):
-- - primary keys are (org_id, <id>), so ids are only ever looked up within
--   one company;
-- - foreign keys include org_id, so a row can only point at a row of the
--   SAME company. An order of company A naming company B's customer is
--   refused by the database itself, whatever the code does;
-- - UNIQUE constraints are per company: two companies may both have a
--   customer with the same email, one company may not have two.
-- org_id is the Better Auth organization id. Companies live in D1, so
-- Postgres cannot hold a foreign key to them; the server only ever takes
-- org_id from the verified token.

CREATE TABLE categories (
  org_id      text    NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 60),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text    NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 120),
  email       text    NOT NULL CHECK (email = lower(email) AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  city        text    NOT NULL CHECK (city = btrim(city) AND length(city) BETWEEN 1 AND 80),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id      text          NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  category_id integer       NOT NULL,
  name        text          NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 120),
  -- Today's price. Each order line keeps its own copy (see order_items).
  list_price  numeric(12,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id       text    NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  order_id     integer GENERATED ALWAYS AS IDENTITY,
  order_number text    NOT NULL CHECK (length(order_number) BETWEEN 1 AND 32),
  customer_id  integer NOT NULL,
  order_date   date    NOT NULL CHECK (order_date >= DATE '2000-01-01'),
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_number),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  order_id   integer       NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- A copy of the price ON PURPOSE. It records what this customer paid on
  -- this order, which is a fact about the sale, not about the product.
  -- products.list_price changes (Basmati Rice went from 2,450 to 2,650 on
  -- 1 August 2026); old orders and old revenue must not change with it.
  -- So this is not the duplication 3NF removes: it depends on the whole key
  -- (this order, this product), and it is allowed to differ from list_price.
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Foreign keys are checked on every insert, and joins follow them, so index
-- the columns that point at other tables (the primary keys are indexed
-- already).
CREATE INDEX products_category_idx   ON products    (org_id, category_id);
CREATE INDEX orders_customer_idx     ON orders      (org_id, customer_id);
CREATE INDEX orders_date_idx         ON orders      (org_id, order_date);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);

-- Load the sample into the demo company. org_demo_stockroom is not a real
-- sign-in company: nobody can connect as it. scripts/seed-company.ts copies
-- its rows into a real company.

INSERT INTO categories (org_id, name)
SELECT DISTINCT 'org_demo_stockroom', product_category
  FROM staging.products_2nf
 ORDER BY 2;

-- One row per customer (by email, now cleaned). Their city is the one on
-- their most recent order, so Al-Madina Store is in Rawalpindi.
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (customer_email) 'org_demo_stockroom', customer_name, customer_email, customer_city
  FROM staging.orders_2nf
 ORDER BY customer_email, order_date DESC, order_number DESC;

-- Today's price is the price of the most recent sale.
INSERT INTO products (org_id, category_id, name, list_price)
SELECT 'org_demo_stockroom', c.category_id, p.product_name, latest.unit_price
  FROM staging.products_2nf AS p
  JOIN categories AS c ON c.org_id = 'org_demo_stockroom' AND c.name = p.product_category
  CROSS JOIN LATERAL (
        SELECT l.unit_price
          FROM staging.order_lines_2nf AS l
          JOIN staging.orders_2nf AS o USING (order_number)
         WHERE l.product_name = p.product_name
         ORDER BY o.order_date DESC, o.order_number DESC
         LIMIT 1) AS latest
 ORDER BY p.product_name;

INSERT INTO orders (org_id, order_number, customer_id, order_date)
SELECT 'org_demo_stockroom', o.order_number, c.customer_id, o.order_date
  FROM staging.orders_2nf AS o
  JOIN customers AS c ON c.org_id = 'org_demo_stockroom' AND c.email = o.customer_email
 ORDER BY o.order_date, o.order_number;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT 'org_demo_stockroom', o.order_id, p.product_id, l.quantity, l.unit_price
  FROM staging.order_lines_2nf AS l
  JOIN orders   AS o ON o.org_id = 'org_demo_stockroom' AND o.order_number = l.order_number
  JOIN products AS p ON p.org_id = 'org_demo_stockroom' AND p.name = l.product_name;
