-- 002_seed_dev_client.sql
-- Seeds a deterministic local development client (API key: dev-local-api-key).
-- SHA-256('dev-local-api-key') = 0e28c4df6a2c7c1623bf8f6d2e83c26bb65d918b5df62ef2fb52eb5ebbf2e1c4

INSERT INTO clients (id, name, api_key_hash, evalora_api_key_ref, defaults)
VALUES (
  '00000000-0000-4000-8000-000000000001',
  'Local Dev Client',
  '0e28c4df6a2c7c1623bf8f6d2e83c26bb65d918b5df62ef2fb52eb5ebbf2e1c4',
  'local-evalora-dev-key',
  '{"sector":"Technology","roleTitle":"Software Engineer","templateId":"default-swe","delivery":"email","language":"en","durationMinutes":30}'::jsonb
)
ON CONFLICT (id) DO NOTHING;
