CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  email text NOT NULL,
  timezone text NOT NULL,
  reminders_enabled boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE login_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  email text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('login', 'delete')),
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  used_at timestamptz
);
CREATE INDEX login_codes_email_idx ON login_codes (lower(email), created_at);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE employers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  tracking_from date NOT NULL,
  archived_at timestamptz,
  UNIQUE (id, user_id)
);
CREATE INDEX employers_user_idx ON employers (user_id);

CREATE TABLE pay_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  employer_id uuid NOT NULL REFERENCES employers ON DELETE CASCADE,
  amount numeric(18,3) NOT NULL CHECK (amount > 0),
  amount_type text NOT NULL CHECK (amount_type IN ('gross', 'net')),
  deduction_pct numeric(6,3) CHECK (deduction_pct BETWEEN 0 AND 100),
  currency char(3) NOT NULL,
  effective_from date NOT NULL,
  CHECK ((amount_type = 'net') = (deduction_pct IS NULL)),
  UNIQUE (employer_id, effective_from)
);

CREATE TABLE pay_schedule_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  terms_id uuid NOT NULL REFERENCES pay_terms ON DELETE CASCADE,
  slot int NOT NULL CHECK (slot > 0),
  day_of_month int NOT NULL CHECK (day_of_month BETWEEN 1 AND 31),
  share_pct numeric(5,2) NOT NULL CHECK (share_pct > 0 AND share_pct <= 100),
  type text NOT NULL CHECK (type IN ('salary', 'advance')),
  UNIQUE (terms_id, slot)
);

-- Сумма долей ровно 100: проверяется при фиксации транзакции.
CREATE FUNCTION check_schedule_shares() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tid uuid := coalesce(NEW.terms_id, OLD.terms_id);
BEGIN
  IF EXISTS (SELECT 1 FROM pay_terms WHERE id = tid)
     AND (SELECT coalesce(sum(share_pct), 0) FROM pay_schedule_items WHERE terms_id = tid) <> 100 THEN
    RAISE EXCEPTION 'schedule shares must total 100' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER schedule_shares_total
  AFTER INSERT OR UPDATE OR DELETE ON pay_schedule_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_schedule_shares();

CREATE TABLE expected_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  employer_id uuid NOT NULL,
  terms_id uuid REFERENCES pay_terms ON DELETE SET NULL,
  period_month date NOT NULL,
  slot int NOT NULL,
  due_date date NOT NULL,
  amount_net numeric(18,3) NOT NULL CHECK (amount_net >= 0),
  currency char(3) NOT NULL,
  is_manual boolean NOT NULL DEFAULT false,
  reminded_at timestamptz,
  FOREIGN KEY (employer_id, user_id) REFERENCES employers (id, user_id) ON DELETE CASCADE,
  UNIQUE (employer_id, period_month, slot),
  UNIQUE (id, user_id, employer_id, currency)
);
CREATE INDEX expected_payments_due_idx ON expected_payments (user_id, due_date);
CREATE INDEX expected_payments_terms_idx ON expected_payments (terms_id);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  employer_id uuid NOT NULL,
  expected_payment_id uuid,
  amount numeric(18,3) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL,
  received_on date NOT NULL,
  type text NOT NULL CHECK (type IN ('salary', 'advance', 'bonus', 'other')),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  idempotency_key text,
  FOREIGN KEY (employer_id, user_id) REFERENCES employers (id, user_id) ON DELETE CASCADE,
  -- Привязка возможна только к выплате того же пользователя, работодателя и валюты.
  FOREIGN KEY (expected_payment_id, user_id, employer_id, currency)
    REFERENCES expected_payments (id, user_id, employer_id, currency),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX payments_received_idx ON payments (user_id, received_on);
CREATE INDEX payments_expected_idx ON payments (expected_payment_id);

-- События не ссылаются на users: в них только псевдоним, без сумм и названий.
CREATE TABLE analytics_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  pseudonym text NOT NULL,
  name text NOT NULL,
  props jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX analytics_events_name_idx ON analytics_events (name, created_at);
