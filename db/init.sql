CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS templates (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- editar um modelo grava uma linha nova; as versões antigas não mudam
CREATE TABLE IF NOT EXISTS template_versions (
  template_id uuid NOT NULL REFERENCES templates (id),
  version     integer NOT NULL,
  name        text NOT NULL,
  body        text NOT NULL,
  variables   jsonb NOT NULL,
  sample      jsonb NOT NULL DEFAULT '{}',
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (template_id, version)
);

CREATE TABLE IF NOT EXISTS batches (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id      uuid NOT NULL,
  template_version integer NOT NULL,
  template_name    text NOT NULL,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deadline_at      timestamptz NOT NULL,
  FOREIGN KEY (template_id, template_version) REFERENCES template_versions (template_id, version)
);

CREATE TABLE IF NOT EXISTS documents (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number           bigserial UNIQUE,
  batch_id         uuid NOT NULL REFERENCES batches (id),
  template_id      uuid NOT NULL,
  template_version integer NOT NULL,
  data             jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'na_fila'
                   CHECK (status IN ('na_fila', 'processando', 'concluido', 'falhou')),
  attempts         integer NOT NULL DEFAULT 0,
  max_attempts     integer NOT NULL,
  manual_retries   integer NOT NULL DEFAULT 0,
  -- sem default: a aplicação grava o próprio relógio, que é o usado para tirar da fila
  next_attempt_at  timestamptz NOT NULL,
  started_at       timestamptz,
  finished_at      timestamptz,
  error            text,
  file_path        text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS documents_queue_idx ON documents (number) WHERE status = 'na_fila';
CREATE INDEX IF NOT EXISTS documents_batch_idx ON documents (batch_id, number);

CREATE TABLE IF NOT EXISTS audit_log (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action           text NOT NULL,
  user_name        text NOT NULL,
  at               timestamptz NOT NULL DEFAULT now(),
  template_id      uuid,
  template_version integer,
  batch_id         uuid,
  document_id      uuid,
  detail           text
);

CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);
