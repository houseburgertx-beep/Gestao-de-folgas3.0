-- Permanent forensic signature tables (minimum 5-year legal retention)

CREATE TABLE IF NOT EXISTS signature_otps (
  otp_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  channel TEXT NOT NULL,
  destination_masked TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'sent',
  request_ip TEXT NOT NULL,
  request_ua TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  verified_at TEXT,
  verified_ip TEXT,
  proof_token_hash TEXT
);
CREATE INDEX IF NOT EXISTS signature_otps_lookup ON signature_otps(uid, doc_id, created_at);
CREATE INDEX IF NOT EXISTS signature_otps_emp ON signature_otps(employee_id, created_at);

CREATE TABLE IF NOT EXISTS signature_events (
  event_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_uid TEXT,
  ip TEXT,
  user_agent TEXT,
  metadata_json TEXT,
  occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS signature_events_doc ON signature_events(doc_id, occurred_at);
CREATE INDEX IF NOT EXISTS signature_events_emp ON signature_events(employee_id, event_type);

CREATE TABLE IF NOT EXISTS signature_vault (
  validation_code TEXT PRIMARY KEY,
  signature_id TEXT NOT NULL UNIQUE,
  doc_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  store_name TEXT NOT NULL,
  doc_title TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  signer_name TEXT NOT NULL,
  signer_cpf_masked TEXT NOT NULL,
  auth_method TEXT NOT NULL,
  otp_channel TEXT,
  otp_destination_masked TEXT,
  otp_verified_at TEXT,
  acceptance_term_id TEXT,
  hash_original_sha256 TEXT NOT NULL,
  hash_pre_seal_sha256 TEXT NOT NULL,
  hash_final_sha256 TEXT NOT NULL,
  pades_signed INTEGER NOT NULL DEFAULT 0,
  pades_subject TEXT,
  pades_cnpj TEXT,
  pades_issuer TEXT,
  pades_serial TEXT,
  pades_valid_until TEXT,
  signed_at TEXT NOT NULL,
  signer_ip TEXT,
  signer_device TEXT,
  audit_trail_json TEXT NOT NULL,
  retention_until TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS signature_vault_orig_hash ON signature_vault(hash_original_sha256);
CREATE INDEX IF NOT EXISTS signature_vault_pre_hash ON signature_vault(hash_pre_seal_sha256);
CREATE INDEX IF NOT EXISTS signature_vault_final_hash ON signature_vault(hash_final_sha256);
CREATE INDEX IF NOT EXISTS signature_vault_doc ON signature_vault(doc_id);
CREATE INDEX IF NOT EXISTS signature_vault_emp ON signature_vault(employee_id);

CREATE TABLE IF NOT EXISTS signature_acceptance_terms (
  term_id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  store_id TEXT NOT NULL,
  term_version TEXT NOT NULL,
  signer_name TEXT NOT NULL,
  signer_cpf_masked TEXT NOT NULL,
  otp_id TEXT,
  otp_channel TEXT,
  otp_destination_masked TEXT,
  term_text_sha256 TEXT NOT NULL,
  signed_pdf_sha256 TEXT NOT NULL,
  validation_code TEXT NOT NULL,
  drive_file_id TEXT,
  ip TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  retention_until TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS signature_terms_emp ON signature_acceptance_terms(employee_id, accepted_at);
