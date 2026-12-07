-- Migración 0005_ai_keys.sql: Cifrado en reposo para claves de IA (AES-256-GCM)
-- Agrega columnas *_enc y anula las columnas en texto plano para garantizar confidencialidad estricta

ALTER TABLE tenant_ai_configs
  ADD COLUMN IF NOT EXISTS deepseek_api_key_enc TEXT,
  ADD COLUMN IF NOT EXISTS openai_api_key_enc TEXT,
  ADD COLUMN IF NOT EXISTS gemini_api_key_enc TEXT,
  ADD COLUMN IF NOT EXISTS key_version INTEGER NOT NULL DEFAULT 1;

-- Anulación de claves en texto plano preexistentes
UPDATE tenant_ai_configs
SET 
  deepseek_api_key = NULL,
  openai_api_key = NULL,
  gemini_api_key = NULL
WHERE deepseek_api_key IS NOT NULL 
   OR openai_api_key IS NOT NULL 
   OR gemini_api_key IS NOT NULL;
