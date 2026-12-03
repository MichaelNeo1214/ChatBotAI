PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ============================================================================
-- Entity 1: users — Account credentials (Argon2id), email verification, MFA
-- ============================================================================
CREATE TABLE IF NOT EXISTS users (
  id                    TEXT PRIMARY KEY,
  email                 TEXT NOT NULL,
  email_key             TEXT NOT NULL UNIQUE,
  name                  TEXT NOT NULL,
  -- Nullable on purpose: a Google-only account has no password until the
  -- owner sets one through the emailed reset flow. Legacy databases created
  -- this column NOT NULL, so the repository writes '' there instead of null.
  password_hash         TEXT,
  role                  TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin', 'superadmin')),
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  email_verified        INTEGER NOT NULL DEFAULT 0,
  -- Google Sign-In: the Firebase subject, how the account was first created,
  -- and the avatar the provider supplied.
  google_uid            TEXT,
  auth_provider         TEXT NOT NULL DEFAULT 'email',
  avatar_url            TEXT,
  email_verification_token TEXT,
  email_verification_expires_at TEXT,
  password_reset_token  TEXT,
  password_reset_expires_at TEXT,
  totp_secret           TEXT,
  totp_backup_codes     TEXT, -- JSON array of hashed backup codes
  totp_enabled          INTEGER NOT NULL DEFAULT 0,
  profile_avatar_url    TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

-- ============================================================================
-- Entity 2: user_settings — Theme, language, preferences, BYOK fallback opt-in
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_settings (
  user_id               TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  theme                 TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('light', 'dark', 'system')),
  accent_color          TEXT NOT NULL DEFAULT '#3b82f6',
  ui_language           TEXT NOT NULL DEFAULT 'en',
  response_language     TEXT NOT NULL DEFAULT 'en',
  timezone              TEXT NOT NULL DEFAULT 'UTC',
  font_size             TEXT NOT NULL DEFAULT 'medium' CHECK (font_size IN ('small', 'medium', 'large')),
  density               TEXT NOT NULL DEFAULT 'comfortable' CHECK (density IN ('compact', 'comfortable')),
  sidebar_collapsed     INTEGER NOT NULL DEFAULT 0,
  keyboard_shortcuts    TEXT NOT NULL DEFAULT '{}', -- JSON config
  sound_enabled         INTEGER NOT NULL DEFAULT 1,
  animation_enabled     INTEGER NOT NULL DEFAULT 1,
  high_contrast         INTEGER NOT NULL DEFAULT 0,
  reduced_motion        INTEGER NOT NULL DEFAULT 0,
  enter_to_send         INTEGER NOT NULL DEFAULT 1,
  auto_scroll           INTEGER NOT NULL DEFAULT 1,
  default_model_id      TEXT,
  default_user_custom_model_id TEXT,
  default_mode          TEXT NOT NULL DEFAULT 'fast' CHECK (default_mode IN ('fast', 'reasoning', 'high-quality', 'coding', 'creative', 'low-latency')),
  custom_system_instruction TEXT,
  data_usage_opt_in     INTEGER NOT NULL DEFAULT 0,
  allow_byok_fallback_to_free INTEGER NOT NULL DEFAULT 0,
  chat_history_enabled  INTEGER NOT NULL DEFAULT 1,
  memory_enabled        INTEGER NOT NULL DEFAULT 1,
  temporary_chat_memory_read INTEGER NOT NULL DEFAULT 0,
  -- Personalization (Section 8). Added by the ALTER TABLE migration in
  -- src/db/index.ts for databases created before these columns existed.
  preferred_language    TEXT NOT NULL DEFAULT 'en',
  response_length       TEXT NOT NULL DEFAULT 'balanced',
  response_style        TEXT NOT NULL DEFAULT 'balanced',
  tone                  TEXT NOT NULL DEFAULT 'neutral',
  coding_language       TEXT NOT NULL DEFAULT 'auto',
  formatting            TEXT NOT NULL DEFAULT 'markdown',
  custom_instructions   TEXT,
  profile_display_name  TEXT,
  profile_occupation    TEXT,
  profile_location      TEXT,
  profile_about         TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

-- ============================================================================
-- Entity 3/4: user_sessions (existing `sessions` table kept for backward compat)
-- Session + device info, expiration, revocation, guest conversion
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_sessions (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT REFERENCES users(id) ON DELETE CASCADE, -- nullable for guest sessions
  session_id            TEXT NOT NULL UNIQUE,
  device_info           TEXT, -- JSON: browser, OS, platform
  ip_hash               TEXT,
  expires_at            TEXT NOT NULL,
  last_active_at        TEXT NOT NULL,
  revoked_at            TEXT,
  guest_converted_to_user_id TEXT REFERENCES users(id),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_session_id ON user_sessions(session_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expiry ON user_sessions(expires_at);

-- Keep legacy `sessions` table used by existing auth code (maps to user_sessions concept)
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

-- One account per Google subject. The partial unique index lives in
-- src/db/index.ts instead of here: on a database written before this column
-- existed the index would be created before the ADD COLUMN migration had a
-- chance to run, and CREATE INDEX on a missing column fails.

-- ============================================================================
-- Entity 5: password_reset_tokens — single-use emailed reset links
--
-- Only the SHA-256 digest is stored, so a database leak cannot be turned into
-- working reset links. A row is consumed by stamping used_at, never deleted,
-- which keeps an audit trail of when a password was last reset.
-- ============================================================================
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_hash ON password_reset_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id);

-- ============================================================================
-- Entity 5: conversations — Metadata, temporary chat, branch tree, sharing
-- ============================================================================
CREATE TABLE IF NOT EXISTS conversations (
  id                    TEXT PRIMARY KEY,
  -- Null for a guest chat: the app must work before anyone signs up. A signed-in
  -- conversation carries user_id, and anonymous_id is cleared when a guest's
  -- chats are claimed at signup. Exactly one of the two identifies the owner.
  user_id               TEXT REFERENCES users(id) ON DELETE CASCADE,
  anonymous_id          TEXT,
  project_id            TEXT REFERENCES projects(id) ON DELETE SET NULL,
  assistant_id          TEXT REFERENCES assistants(id) ON DELETE SET NULL,
  title                 TEXT NOT NULL DEFAULT 'New chat',
  is_temporary          INTEGER NOT NULL DEFAULT 0,
  -- Per-conversation Memory switch (Section 8): 0 means this thread neither
  -- reads nor writes user_memories, independent of the account-wide switch.
  memory_enabled        INTEGER NOT NULL DEFAULT 1,
  expires_at            TEXT,
  is_pinned             INTEGER NOT NULL DEFAULT 0,
  is_archived           INTEGER NOT NULL DEFAULT 0,
  deleted_at            TEXT,
  tags                  TEXT NOT NULL DEFAULT '[]', -- JSON array
  active_leaf_message_id TEXT,
  model_id              TEXT,
  user_custom_model_id  TEXT REFERENCES user_custom_models(id),
  credential_source     TEXT NOT NULL DEFAULT 'platform_free' CHECK (credential_source IN ('platform_free', 'user_byok')),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  CHECK (user_id IS NOT NULL OR anonymous_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_anonymous ON conversations(anonymous_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_temp ON conversations(is_temporary, user_id);
CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id);
CREATE INDEX IF NOT EXISTS idx_conversations_assistant ON conversations(assistant_id);

-- ============================================================================
-- Entity 6: messages — Tree structure, tool calls, citations, credential source
-- ============================================================================
CREATE TABLE IF NOT EXISTS messages (
  id                    TEXT PRIMARY KEY,
  conversation_id       TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  parent_message_id     TEXT REFERENCES messages(id) ON DELETE SET NULL,
  role                  TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
  content               TEXT NOT NULL,
  reasoning_content     TEXT,
  model_identifier      TEXT,
  credential_source     TEXT NOT NULL DEFAULT 'platform_free' CHECK (credential_source IN ('platform_free', 'user_byok')),
  status                TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'completed', 'failed', 'cancelled')),
  token_input           INTEGER DEFAULT 0,
  token_output          INTEGER DEFAULT 0,
  citations             TEXT NOT NULL DEFAULT '[]', -- JSON array of citation objects
  tool_calls            TEXT NOT NULL DEFAULT '[]', -- JSON array
  tool_results          TEXT NOT NULL DEFAULT '[]', -- JSON array
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_message_id);
CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status);

-- ============================================================================
-- Entity 7: message_attachments — Links messages to files / generated images
-- ============================================================================
CREATE TABLE IF NOT EXISTS message_attachments (
  id                    TEXT PRIMARY KEY,
  message_id            TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  uploaded_file_id      TEXT REFERENCES uploaded_files(id) ON DELETE SET NULL,
  generated_image_id    TEXT REFERENCES generated_images(id) ON DELETE SET NULL,
  attachment_type       TEXT NOT NULL CHECK (attachment_type IN ('file', 'image')),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_message_attachments_message ON message_attachments(message_id);

-- ============================================================================
-- Entity 8: conversation_shares — Public/private links, PII redaction, expiry
-- ============================================================================
CREATE TABLE IF NOT EXISTS conversation_shares (
  id                    TEXT PRIMARY KEY,
  conversation_id       TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id            TEXT REFERENCES messages(id) ON DELETE SET NULL,
  share_token           TEXT NOT NULL UNIQUE,
  visibility            TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'password_protected')),
  password_hash         TEXT,
  redact_pii            INTEGER NOT NULL DEFAULT 1,
  expires_at            TEXT,
  revoked_at            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_conversation_shares_token ON conversation_shares(share_token);
CREATE INDEX IF NOT EXISTS idx_conversation_shares_conv ON conversation_shares(conversation_id);

-- ============================================================================
-- Entity 9: archived_conversations — Archive metadata, folder mapping
-- ============================================================================
CREATE TABLE IF NOT EXISTS archived_conversations (
  id                    TEXT PRIMARY KEY,
  conversation_id       TEXT NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  folder                TEXT DEFAULT 'archive',
  archived_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_archived_conversations_user ON archived_conversations(user_id);

-- ============================================================================
-- Entity 10: user_memories — Persistent memory with categories & approval
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_memories (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id            TEXT REFERENCES projects(id) ON DELETE SET NULL,
  category              TEXT NOT NULL DEFAULT 'general' CHECK (category IN ('preferences', 'projects', 'learning', 'work', 'instructions', 'general')),
  content               TEXT NOT NULL,
  source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  approval_status       TEXT NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('approved', 'pending')),
  expires_at            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_user_memories_user ON user_memories(user_id);
CREATE INDEX IF NOT EXISTS idx_user_memories_category ON user_memories(user_id, category);
CREATE INDEX IF NOT EXISTS idx_user_memories_project ON user_memories(project_id);

-- ============================================================================
-- Entity 11: projects — Workspace projects
-- ============================================================================
CREATE TABLE IF NOT EXISTS projects (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT,
  owner_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  description           TEXT,
  icon                  TEXT,
  color                 TEXT,
  custom_instructions   TEXT,
  is_favorite           INTEGER NOT NULL DEFAULT 0,
  is_archived           INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);
CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id);

-- ============================================================================
-- Entity 12: project_members — RBAC: owner / editor / read_only
-- ============================================================================
CREATE TABLE IF NOT EXISTS project_members (
  project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role                  TEXT NOT NULL DEFAULT 'read_only' CHECK (role IN ('owner', 'editor', 'read_only')),
  invited_by            TEXT REFERENCES users(id) ON DELETE SET NULL,
  joined_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members(user_id);

-- ============================================================================
-- Entity 13: project_files — Files belonging to a project
-- ============================================================================
CREATE TABLE IF NOT EXISTS project_files (
  project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id               TEXT NOT NULL REFERENCES uploaded_files(id) ON DELETE CASCADE,
  added_by              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  PRIMARY KEY (project_id, file_id)
);

-- ============================================================================
-- Entity 14: assistants — Custom AI assistants
-- ============================================================================
CREATE TABLE IF NOT EXISTS assistants (
  id                    TEXT PRIMARY KEY,
  creator_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  description           TEXT,
  avatar_url            TEXT,
  system_instruction    TEXT,
  behavior_config       TEXT NOT NULL DEFAULT '{}', -- JSON
  response_style        TEXT DEFAULT 'balanced',
  preferred_model_id    TEXT,
  user_custom_model_id  TEXT REFERENCES user_custom_models(id),
  greeting_message      TEXT,
  conversation_starters TEXT NOT NULL DEFAULT '[]', -- JSON array
  visibility            TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared', 'public', 'featured')),
  category              TEXT DEFAULT 'general' CHECK (category IN ('coding', 'study', 'writing', 'data_analyst', 'research', 'business', 'general')),
  rating_avg            REAL DEFAULT 0,
  rating_count          INTEGER DEFAULT 0,
  -- 1 for the seeded archetype templates (Section 9.3); they are copied into
  -- an account on first library access and never treated as user-authored.
  is_builtin            INTEGER NOT NULL DEFAULT 0,
  is_archived           INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_assistants_creator ON assistants(creator_id);
CREATE INDEX IF NOT EXISTS idx_assistants_visibility ON assistants(visibility);
CREATE INDEX IF NOT EXISTS idx_assistants_category ON assistants(category);

-- ============================================================================
-- Entity 15: assistant_tools — Granular tool toggles per assistant
-- ============================================================================
CREATE TABLE IF NOT EXISTS assistant_tools (
  assistant_id          TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  tool_key              TEXT NOT NULL,
  is_enabled            INTEGER NOT NULL DEFAULT 1,
  config                TEXT NOT NULL DEFAULT '{}', -- JSON
  PRIMARY KEY (assistant_id, tool_key)
);

-- ============================================================================
-- Entity 16: scheduled_tasks — Server-scheduled recurring/one-time tasks
-- ============================================================================
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id       TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  assistant_id          TEXT REFERENCES assistants(id) ON DELETE SET NULL,
  title                 TEXT NOT NULL,
  prompt                TEXT NOT NULL,
  schedule_type         TEXT NOT NULL DEFAULT 'one_time' CHECK (schedule_type IN ('one_time', 'daily', 'weekly', 'monthly', 'custom')),
  cron_expression       TEXT,
  timezone              TEXT NOT NULL DEFAULT 'UTC',
  next_run_at           TEXT NOT NULL,
  last_run_at           TEXT,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'failed')),
  retry_count           INTEGER NOT NULL DEFAULT 0,
  max_retries           INTEGER NOT NULL DEFAULT 3,
  backoff_seconds       INTEGER NOT NULL DEFAULT 60,
  notification_channels TEXT NOT NULL DEFAULT '["in_app"]', -- JSON array
  -- Section 7.2 task archetypes and the state an execution needs.
  -- Added by the ALTER TABLE migration in src/db/index.ts for older files.
  task_kind             TEXT NOT NULL DEFAULT 'reminder',
  source_url            TEXT,
  custom_interval_minutes INTEGER,
  last_output           TEXT,
  last_error            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user ON scheduled_tasks(user_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_next_run ON scheduled_tasks(next_run_at, status);

-- ============================================================================
-- Entity 17: task_executions — Execution history, idempotency
-- ============================================================================
CREATE TABLE IF NOT EXISTS task_executions (
  id                    TEXT PRIMARY KEY,
  task_id               TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  idempotency_key       TEXT NOT NULL UNIQUE,
  status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  started_at            TEXT,
  finished_at           TEXT,
  output_summary        TEXT,
  result_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  error_message         TEXT,
  attempt_number        INTEGER NOT NULL DEFAULT 1,
  scheduled_for         TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_task_executions_task ON task_executions(task_id);
CREATE INDEX IF NOT EXISTS idx_task_executions_idempotency ON task_executions(idempotency_key);

-- ============================================================================
-- Entity 18: notifications — In-app, push, email
-- ============================================================================
CREATE TABLE IF NOT EXISTS notifications (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category              TEXT NOT NULL DEFAULT 'system',
  title                 TEXT NOT NULL,
  body                  TEXT NOT NULL,
  action_url            TEXT,
  is_read               INTEGER NOT NULL DEFAULT 0,
  delivery_channels     TEXT NOT NULL DEFAULT '["in_app"]', -- JSON array
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id, is_read);

-- ============================================================================
-- Entity 19: generated_images — Image generation history
-- ============================================================================
CREATE TABLE IF NOT EXISTS generated_images (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id       TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  parent_image_id       TEXT REFERENCES generated_images(id) ON DELETE SET NULL,
  prompt                TEXT NOT NULL,
  enhanced_prompt       TEXT,
  model_identifier      TEXT NOT NULL,
  aspect_ratio          TEXT NOT NULL DEFAULT '1:1',
  resolution            TEXT NOT NULL DEFAULT '1024x1024',
  style                 TEXT,
  mask_data_url         TEXT,
  storage_key           TEXT NOT NULL,
  format                TEXT NOT NULL DEFAULT 'png',
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_generated_images_user ON generated_images(user_id);
CREATE INDEX IF NOT EXISTS idx_generated_images_conv ON generated_images(conversation_id);

-- ============================================================================
-- Entity 20: uploaded_files — File metadata, scan & parse status
-- ============================================================================
CREATE TABLE IF NOT EXISTS uploaded_files (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  original_filename     TEXT NOT NULL,
  mime_type             TEXT NOT NULL,
  size_bytes            INTEGER NOT NULL,
  sha256_hash           TEXT NOT NULL,
  storage_key           TEXT NOT NULL,
  scan_status           TEXT NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending', 'clean', 'infected', 'failed')),
  parse_status          TEXT NOT NULL DEFAULT 'pending' CHECK (parse_status IN ('pending', 'processing', 'completed', 'failed')),
  extracted_text_key    TEXT,
  page_count            INTEGER,
  expires_at            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_uploaded_files_user ON uploaded_files(user_id);
CREATE INDEX IF NOT EXISTS idx_uploaded_files_sha256 ON uploaded_files(sha256_hash);

-- ============================================================================
-- Entity 21: knowledge_bases — RAG knowledge bases
-- ============================================================================
CREATE TABLE IF NOT EXISTS knowledge_bases (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id            TEXT REFERENCES projects(id) ON DELETE SET NULL,
  assistant_id          TEXT REFERENCES assistants(id) ON DELETE SET NULL,
  name                  TEXT NOT NULL,
  description           TEXT,
  embedding_model       TEXT NOT NULL DEFAULT 'text-embedding-3-small',
  chunk_size            INTEGER NOT NULL DEFAULT 1000,
  chunk_overlap         INTEGER NOT NULL DEFAULT 200,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_knowledge_bases_user ON knowledge_bases(user_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_bases_project ON knowledge_bases(project_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_bases_assistant ON knowledge_bases(assistant_id);

-- ============================================================================
-- Entity 22: knowledge_documents — Documents in a knowledge base
-- ============================================================================
CREATE TABLE IF NOT EXISTS knowledge_documents (
  id                    TEXT PRIMARY KEY,
  knowledge_base_id     TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  file_id               TEXT NOT NULL REFERENCES uploaded_files(id) ON DELETE CASCADE,
  index_status          TEXT NOT NULL DEFAULT 'pending' CHECK (index_status IN ('pending', 'indexing', 'indexed', 'failed')),
  chunk_count           INTEGER NOT NULL DEFAULT 0,
  metadata              TEXT NOT NULL DEFAULT '{}', -- JSON
  indexed_at            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_knowledge_documents_kb ON knowledge_documents(knowledge_base_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_documents_file ON knowledge_documents(file_id);

-- ============================================================================
-- Entity 23: api_providers — Platform-level providers (incl. OpenRouter free pool)
-- ============================================================================
CREATE TABLE IF NOT EXISTS api_providers (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  slug                  TEXT NOT NULL UNIQUE,
  base_url              TEXT NOT NULL,
  encrypted_api_key     TEXT,
  is_enabled            INTEGER NOT NULL DEFAULT 1,
  is_platform_free_pool INTEGER NOT NULL DEFAULT 0,
  priority              INTEGER NOT NULL DEFAULT 100,
  rate_limit_rpm        INTEGER NOT NULL DEFAULT 60,
  health_status         TEXT NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('healthy', 'degraded', 'down', 'unknown')),
  avg_latency_ms        INTEGER DEFAULT 0,
  capabilities_config   TEXT NOT NULL DEFAULT '{}', -- JSON
  last_health_check_at  TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

-- ============================================================================
-- Entity 24: ai_models — Platform-registered models
-- ============================================================================
CREATE TABLE IF NOT EXISTS ai_models (
  id                    TEXT PRIMARY KEY,
  provider_id           TEXT NOT NULL REFERENCES api_providers(id) ON DELETE CASCADE,
  model_identifier      TEXT NOT NULL,
  display_name          TEXT NOT NULL,
  description           TEXT,
  is_platform_free      INTEGER NOT NULL DEFAULT 0,
  context_window        INTEGER NOT NULL DEFAULT 128000,
  max_output_tokens     INTEGER NOT NULL DEFAULT 4096,
  modes                 TEXT NOT NULL DEFAULT '["fast"]', -- JSON array
  supports_streaming    INTEGER NOT NULL DEFAULT 1,
  supports_vision       INTEGER NOT NULL DEFAULT 0,
  supports_image_gen    INTEGER NOT NULL DEFAULT 0,
  supports_web_search   INTEGER NOT NULL DEFAULT 0,
  supports_audio        INTEGER NOT NULL DEFAULT 0,
  supports_files        INTEGER NOT NULL DEFAULT 0,
  supports_tools        INTEGER NOT NULL DEFAULT 0,
  supports_json_mode    INTEGER NOT NULL DEFAULT 0,
  supported_params      TEXT NOT NULL DEFAULT '[]', -- JSON array
  fallback_model_id     TEXT REFERENCES ai_models(id) ON DELETE SET NULL,
  is_default            INTEGER NOT NULL DEFAULT 0,
  is_enabled            INTEGER NOT NULL DEFAULT 1,
  min_plan_tier         TEXT NOT NULL DEFAULT 'free' CHECK (min_plan_tier IN ('free', 'basic', 'pro', 'premium', 'enterprise')),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_models_provider ON ai_models(provider_id);
CREATE INDEX IF NOT EXISTS idx_ai_models_free ON ai_models(is_platform_free, is_enabled);
CREATE INDEX IF NOT EXISTS idx_ai_models_default ON ai_models(is_default);

-- ============================================================================
-- Entity 25: user_provider_keys — User BYOK credentials (AES-256-GCM encrypted)
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_provider_keys (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_slug         TEXT NOT NULL CHECK (provider_slug IN ('openrouter', 'openai', 'anthropic', 'google', 'deepseek', 'groq', 'mistral', 'xai', 'together', 'fireworks', 'custom')),
  label                 TEXT NOT NULL,
  base_url              TEXT,
  encrypted_api_key     TEXT NOT NULL, -- AES-256-GCM: base64url(iv || ciphertext || tag)
  key_hint              TEXT NOT NULL, -- sk-...7f3a
  custom_headers_encrypted TEXT, -- AES-256-GCM encrypted JSON
  is_enabled            INTEGER NOT NULL DEFAULT 1,
  last_verified_at      TEXT,
  last_error            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_user_provider_keys_user ON user_provider_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_user_provider_keys_slug ON user_provider_keys(user_id, provider_slug);

-- ============================================================================
-- Entity 26: user_custom_models — User BYOK custom models
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_custom_models (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_provider_key_id  TEXT NOT NULL REFERENCES user_provider_keys(id) ON DELETE CASCADE,
  model_identifier      TEXT NOT NULL,
  display_name          TEXT NOT NULL,
  description           TEXT,
  context_window        INTEGER NOT NULL DEFAULT 128000,
  max_output_tokens     INTEGER NOT NULL DEFAULT 4096,
  modes                 TEXT NOT NULL DEFAULT '["fast"]', -- JSON array
  supports_streaming    INTEGER NOT NULL DEFAULT 1,
  supports_vision       INTEGER NOT NULL DEFAULT 0,
  supports_image_gen    INTEGER NOT NULL DEFAULT 0,
  supports_web_search   INTEGER NOT NULL DEFAULT 0,
  supports_audio        INTEGER NOT NULL DEFAULT 0,
  supports_files        INTEGER NOT NULL DEFAULT 0,
  supports_tools        INTEGER NOT NULL DEFAULT 0,
  supports_json_mode    INTEGER NOT NULL DEFAULT 0,
  supported_params      TEXT NOT NULL DEFAULT '[]', -- JSON array
  fallback_user_model_id TEXT REFERENCES user_custom_models(id) ON DELETE SET NULL,
  is_favorite           INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_user_custom_models_user ON user_custom_models(user_id);
CREATE INDEX IF NOT EXISTS idx_user_custom_models_key ON user_custom_models(user_provider_key_id);

-- ============================================================================
-- Entity 27: usage_logs — Token metering, split by credential source
-- ============================================================================
CREATE TABLE IF NOT EXISTS usage_logs (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id       TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  credential_source     TEXT NOT NULL CHECK (credential_source IN ('platform_free', 'user_byok')),
  model_identifier      TEXT NOT NULL,
  tool_key              TEXT,
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  image_count           INTEGER NOT NULL DEFAULT 0,
  search_count          INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd    REAL NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_usage_logs_user ON usage_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_logs_source ON usage_logs(credential_source, created_at);

-- ============================================================================
-- Entity 28: subscriptions — Plan tier, billing cycle, quotas
-- ============================================================================
CREATE TABLE IF NOT EXISTS subscriptions (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_tier             TEXT NOT NULL DEFAULT 'free' CHECK (plan_tier IN ('free', 'basic', 'pro', 'premium', 'enterprise')),
  billing_cycle         TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly', 'yearly')),
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'canceled', 'trialing', 'expired')),
  current_period_start  TEXT NOT NULL,
  current_period_end    TEXT NOT NULL,
  custom_quotas         TEXT NOT NULL DEFAULT '{}', -- JSON
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);

-- ============================================================================
-- Entity 29: payments — Payment history, invoices
-- ============================================================================
CREATE TABLE IF NOT EXISTS payments (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id       TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  amount                REAL NOT NULL,
  currency              TEXT NOT NULL DEFAULT 'USD',
  status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed', 'refunded')),
  invoice_number        TEXT,
  invoice_url           TEXT,
  paid_at               TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id);

-- ============================================================================
-- Entity 30: feedback — Like/dislike, reports, quality ratings
-- ============================================================================
CREATE TABLE IF NOT EXISTS feedback (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT REFERENCES users(id) ON DELETE SET NULL,
  message_id            TEXT REFERENCES messages(id) ON DELETE SET NULL,
  rating                TEXT NOT NULL CHECK (rating IN ('like', 'dislike')),
  category              TEXT CHECK (category IN ('incorrect_info', 'harmful_content', 'technical_issue')),
  comment               TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_feedback_message ON feedback(message_id);
CREATE INDEX IF NOT EXISTS idx_feedback_user ON feedback(user_id);

-- ============================================================================
-- Entity 31: audit_logs — Security & admin audit trail
-- ============================================================================
CREATE TABLE IF NOT EXISTS audit_logs (
  id                    TEXT PRIMARY KEY,
  actor_user_id         TEXT REFERENCES users(id) ON DELETE SET NULL,
  action                TEXT NOT NULL,
  resource_type         TEXT NOT NULL,
  resource_id           TEXT,
  ip_hash               TEXT NOT NULL,
  metadata              TEXT NOT NULL DEFAULT '{}', -- JSON
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_user_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, created_at);

-- ============================================================================
-- Entity 32: canvas_documents — Split-screen Canvas & Document Editor
-- ============================================================================
CREATE TABLE IF NOT EXISTS canvas_documents (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id       TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  title                 TEXT NOT NULL DEFAULT 'Untitled document',
  mode                  TEXT NOT NULL DEFAULT 'markdown' CHECK (mode IN ('richtext', 'markdown', 'code')),
  language              TEXT DEFAULT 'text',
  content               TEXT NOT NULL DEFAULT '',
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_canvas_documents_user ON canvas_documents(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_canvas_documents_conv ON canvas_documents(conversation_id);

-- ============================================================================
-- Entity 33: canvas_versions — Version history with diff support
-- ============================================================================
CREATE TABLE IF NOT EXISTS canvas_versions (
  id                    TEXT PRIMARY KEY,
  document_id           TEXT NOT NULL REFERENCES canvas_documents(id) ON DELETE CASCADE,
  version_number        INTEGER NOT NULL,
  title                 TEXT NOT NULL DEFAULT 'Untitled document',
  content               TEXT NOT NULL DEFAULT '',
  change_summary        TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_canvas_versions_document ON canvas_versions(document_id, version_number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_canvas_versions_document_number
  ON canvas_versions(document_id, version_number);

-- ============================================================================
-- Entity 34: voice_playback_history — Audio Playback History (Section 11.2)
-- ============================================================================
CREATE TABLE IF NOT EXISTS voice_playback_history (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT REFERENCES users(id) ON DELETE CASCADE,
  anonymous_id          TEXT,
  conversation_id       TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  message_id            TEXT REFERENCES messages(id) ON DELETE SET NULL,
  text                  TEXT NOT NULL,
  voice                 TEXT NOT NULL DEFAULT 'alloy',
  language              TEXT NOT NULL DEFAULT 'en',
  speed                 REAL NOT NULL DEFAULT 1,
  provider              TEXT NOT NULL,
  model                 TEXT,
  duration_ms           INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  CHECK ((user_id IS NOT NULL AND anonymous_id IS NULL)
      OR (user_id IS NULL AND anonymous_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_voice_playback_user ON voice_playback_history(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_voice_playback_anon ON voice_playback_history(anonymous_id, created_at DESC);

-- ============================================================================
-- Vector embeddings table (paired with knowledge_documents for RAG)
-- ============================================================================
CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id                    TEXT PRIMARY KEY,
  document_id           TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  chunk_index           INTEGER NOT NULL,
  content               TEXT NOT NULL,
  embedding             TEXT, -- JSON array of floats (stored as JSON text)
  metadata              TEXT NOT NULL DEFAULT '{}', -- JSON
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_doc ON knowledge_chunks(document_id);

-- ============================================================================
-- Web search / Deep Research (Section 6)
-- ============================================================================
-- A research session is scoped by an owner id that may be an account or a
-- guest browser, so the search feature works before signup. Steps are appended
-- as they happen, which is what makes a stopped run resumable.
CREATE TABLE IF NOT EXISTS research_sessions (
  id                    TEXT PRIMARY KEY,
  owner_id              TEXT NOT NULL,
  user_id               TEXT,
  question              TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'running'
                          CHECK (status IN ('running', 'completed', 'cancelled', 'failed')),
  plan_json             TEXT NOT NULL DEFAULT '{}',
  report_markdown       TEXT,
  citations_json        TEXT NOT NULL DEFAULT '[]',
  sources_json          TEXT NOT NULL DEFAULT '[]',
  progress              INTEGER NOT NULL DEFAULT 0,
  error                 TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_research_sessions_owner ON research_sessions(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS research_steps (
  id                    TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL,
  step_index            INTEGER NOT NULL,
  phase                 TEXT NOT NULL,
  title                 TEXT NOT NULL,
  detail_json           TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_research_steps_session ON research_steps(session_id, step_index);

-- ============================================================================
-- Entity 40: notification_preferences — channel/category toggles, quiet hours
-- ============================================================================
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id               TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  in_app                INTEGER NOT NULL DEFAULT 1,
  browser_push          INTEGER NOT NULL DEFAULT 0,
  email                 INTEGER NOT NULL DEFAULT 0,
  scheduled_task        INTEGER NOT NULL DEFAULT 1,
  task_completed        INTEGER NOT NULL DEFAULT 1,
  task_failed           INTEGER NOT NULL DEFAULT 1,
  generation_complete   INTEGER NOT NULL DEFAULT 1,
  file_processed        INTEGER NOT NULL DEFAULT 1,
  project_shared        INTEGER NOT NULL DEFAULT 1,
  security              INTEGER NOT NULL DEFAULT 1,
  system                INTEGER NOT NULL DEFAULT 1,
  maintenance           INTEGER NOT NULL DEFAULT 1,
  quiet_hours_start     TEXT,
  quiet_hours_end       TEXT,
  quiet_hours_timezone  TEXT NOT NULL DEFAULT 'UTC',
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

-- ============================================================================
-- Entity 41: push_subscriptions — Web Push endpoints + delivery status
-- ============================================================================
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint              TEXT NOT NULL UNIQUE,
  p256dh                TEXT NOT NULL,
  auth                  TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'failed')),
  failure_count         INTEGER NOT NULL DEFAULT 0,
  last_error            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);

-- ============================================================================
-- Entity 42: activity_events — Activity Center feed (Section 19.2)
-- ============================================================================
CREATE TABLE IF NOT EXISTS activity_events (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type                  TEXT NOT NULL,
  title                 TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  entity_type           TEXT,
  entity_id             TEXT,
  conversation_id       TEXT,
  action_url            TEXT,
  metadata              TEXT NOT NULL DEFAULT '{}', -- JSON
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_activity_events_user ON activity_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_status ON activity_events(user_id, status);

-- ============================================================================
-- Entity 43: task_audit_log — Section 23.4 audit trail
-- ============================================================================
CREATE TABLE IF NOT EXISTS task_audit_log (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT,
  task_id               TEXT,
  action                TEXT NOT NULL,
  detail                TEXT NOT NULL DEFAULT '{}', -- JSON
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_task_audit_log_task ON task_audit_log(task_id, created_at DESC);

-- ============================================================================
-- Entities 44–50: workspaces, folders, collections, global search, project log
-- (Sections 10, 15 and 16)
-- ============================================================================
CREATE TABLE IF NOT EXISTS workspaces (
  id                    TEXT PRIMARY KEY,
  owner_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  description           TEXT,
  icon                  TEXT,
  color                 TEXT,
  custom_instructions   TEXT,
  is_default            INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON workspaces(owner_id);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id          TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role                  TEXT NOT NULL DEFAULT 'read_only' CHECK (role IN ('owner', 'editor', 'read_only')),
  invited_by            TEXT REFERENCES users(id) ON DELETE SET NULL,
  joined_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members(user_id);

CREATE TABLE IF NOT EXISTS project_folders (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  position              INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_project_folders_user ON project_folders(user_id, position);

CREATE TABLE IF NOT EXISTS collections (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  description           TEXT,
  kind                  TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'document', 'mixed')),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_collections_user ON collections(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS collection_items (
  collection_id         TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  item_id               TEXT NOT NULL,
  item_type             TEXT NOT NULL DEFAULT 'conversation' CHECK (item_type IN ('conversation', 'document', 'file')),
  added_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  PRIMARY KEY (collection_id, item_id, item_type)
);

CREATE TABLE IF NOT EXISTS search_history (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  query                 TEXT NOT NULL,
  scope                 TEXT NOT NULL DEFAULT 'all',
  result_count          INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_search_history_user ON search_history(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS project_activity_logs (
  id                    TEXT PRIMARY KEY,
  project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id               TEXT REFERENCES users(id) ON DELETE SET NULL,
  action                TEXT NOT NULL,
  detail                TEXT NOT NULL DEFAULT '{}', -- JSON
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_project_activity_logs_project ON project_activity_logs(project_id, created_at DESC);

-- ============================================================================
-- Entities 51–57: assistant library, agent runs, sandbox, tool history
-- (Sections 9, 13, 14 and 23.3)
-- ============================================================================

-- Entity 51: assistant_favorites — starred assistants per account
CREATE TABLE IF NOT EXISTS assistant_favorites (
  assistant_id          TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  PRIMARY KEY (assistant_id, user_id)
);

-- Entity 52: assistant_ratings — one rating per account and assistant
CREATE TABLE IF NOT EXISTS assistant_ratings (
  assistant_id          TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating                INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  feedback              TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  PRIMARY KEY (assistant_id, user_id)
);

-- Entity 53: agent_runs — one multi-step agent execution
CREATE TABLE IF NOT EXISTS agent_runs (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id       TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  assistant_id          TEXT REFERENCES assistants(id) ON DELETE SET NULL,
  goal                  TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'planning'
                        CHECK (status IN ('planning', 'running', 'awaiting_approval', 'completed', 'failed', 'cancelled')),
  plan                  TEXT NOT NULL DEFAULT '[]', -- JSON array
  memory                TEXT NOT NULL DEFAULT '[]', -- JSON array
  max_steps             INTEGER NOT NULL DEFAULT 8,
  step_count            INTEGER NOT NULL DEFAULT 0,
  error                 TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  completed_at          TEXT
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_user ON agent_runs(user_id, created_at DESC);

-- Entity 54: agent_steps — the ordered execution log of one run
CREATE TABLE IF NOT EXISTS agent_steps (
  id                    TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  position              INTEGER NOT NULL,
  kind                  TEXT NOT NULL DEFAULT 'tool'
                        CHECK (kind IN ('plan', 'tool', 'approval', 'answer', 'error')),
  tool_key              TEXT,
  title                 TEXT NOT NULL,
  input                 TEXT NOT NULL DEFAULT '{}', -- JSON
  output                TEXT NOT NULL DEFAULT '{}', -- JSON
  status                TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'running', 'awaiting_approval', 'completed', 'failed', 'skipped', 'rejected')),
  error                 TEXT,
  started_at            TEXT,
  finished_at           TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  UNIQUE (run_id, position)
);

CREATE INDEX IF NOT EXISTS idx_agent_steps_run ON agent_steps(run_id, position);

-- Entity 55: sandbox_runs — one isolated code interpreter execution
CREATE TABLE IF NOT EXISTS sandbox_runs (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  language              TEXT NOT NULL DEFAULT 'python',
  code                  TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'running', 'completed', 'failed', 'timeout', 'unavailable')),
  stdout                TEXT NOT NULL DEFAULT '',
  stderr                TEXT NOT NULL DEFAULT '',
  exit_code             INTEGER,
  duration_ms           INTEGER NOT NULL DEFAULT 0,
  error                 TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_sandbox_runs_user ON sandbox_runs(user_id, created_at DESC);

-- Entity 56: sandbox_artifacts — files a sandbox run produced
CREATE TABLE IF NOT EXISTS sandbox_artifacts (
  id                    TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL REFERENCES sandbox_runs(id) ON DELETE CASCADE,
  filename              TEXT NOT NULL,
  mime_type             TEXT NOT NULL,
  size_bytes            INTEGER NOT NULL,
  content_base64        TEXT NOT NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_sandbox_artifacts_run ON sandbox_artifacts(run_id);

-- Entity 57: tool_invocations — Section 14.2 tool execution history
CREATE TABLE IF NOT EXISTS tool_invocations (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id       TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  tool_key              TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'cancelled')),
  input                 TEXT NOT NULL DEFAULT '{}', -- JSON
  output                TEXT NOT NULL DEFAULT '{}', -- JSON
  error                 TEXT,
  duration_ms           INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_tool_invocations_user ON tool_invocations(user_id, created_at DESC);

-- ============================================================================
-- Entities 58–65: integrations, feedback reports, suggestions, changelog
-- (Sections 18, 20 and 21)
-- ============================================================================

-- Entity 58: user_integrations — one connection per provider and account.
-- Every secret column holds AES-256-GCM ciphertext; plaintext never leaves RAM.
CREATE TABLE IF NOT EXISTS user_integrations (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider              TEXT NOT NULL,
  auth_type             TEXT NOT NULL DEFAULT 'oauth2'
                        CHECK (auth_type IN ('oauth2', 'api_key', 'webhook', 'none')),
  account_label         TEXT,
  status                TEXT NOT NULL DEFAULT 'connected'
                        CHECK (status IN ('connected', 'pending', 'error', 'revoked')),
  scopes                TEXT NOT NULL DEFAULT '[]', -- JSON array of granted scopes
  allowed_resources     TEXT NOT NULL DEFAULT '[]', -- JSON array of resource ids/names
  config                TEXT NOT NULL DEFAULT '{}', -- JSON non-secret settings (base URL, channel...)
  encrypted_access_token TEXT,
  encrypted_refresh_token TEXT,
  encrypted_credentials TEXT, -- JSON blob, encrypted: API key / webhook secret / headers
  token_expires_at      TEXT,
  last_sync_at          TEXT,
  last_refresh_at       TEXT,
  last_error            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  UNIQUE (user_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_user_integrations_user ON user_integrations(user_id);

-- Entity 59: integration_logs — audit trail for every connection action
CREATE TABLE IF NOT EXISTS integration_logs (
  id                    TEXT PRIMARY KEY,
  integration_id        TEXT NOT NULL REFERENCES user_integrations(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action                TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error')),
  detail                TEXT NOT NULL DEFAULT '{}', -- JSON, never credentials
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_integration_logs_integration
  ON integration_logs(integration_id, created_at DESC);

-- Entity 60: suggestions — bug / feature request portal
CREATE TABLE IF NOT EXISTS suggestions (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT REFERENCES users(id) ON DELETE SET NULL,
  type                  TEXT NOT NULL DEFAULT 'feature'
                        CHECK (type IN ('bug', 'feature', 'improvement')),
  title                 TEXT NOT NULL,
  body                  TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'open'
                        CHECK (status IN ('open', 'planned', 'in_progress', 'done', 'declined')),
  upvote_count          INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_suggestions_status ON suggestions(status, upvote_count DESC);

-- Entity 61: suggestion_votes — one vote per account and suggestion
CREATE TABLE IF NOT EXISTS suggestion_votes (
  suggestion_id         TEXT NOT NULL REFERENCES suggestions(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  PRIMARY KEY (suggestion_id, user_id)
);

-- Entity 62: changelog_views — what release an account has already seen
CREATE TABLE IF NOT EXISTS changelog_views (
  user_id               TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_seen_version     TEXT NOT NULL,
  seen_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

-- ============================================================================
-- Entities 63–70: Admin, CMS, feature flags and the Public Developer API
-- (Sections 22 and 25)
-- ============================================================================

-- Entity 63: feature_flags — runtime switches with plan/user overrides
CREATE TABLE IF NOT EXISTS feature_flags (
  key                   TEXT PRIMARY KEY,
  description           TEXT NOT NULL DEFAULT '',
  enabled               INTEGER NOT NULL DEFAULT 1,
  rollout_percentage    INTEGER NOT NULL DEFAULT 100
                        CHECK (rollout_percentage BETWEEN 0 AND 100),
  updated_by            TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE TABLE IF NOT EXISTS feature_flag_overrides (
  id                    TEXT PRIMARY KEY,
  flag_key              TEXT NOT NULL REFERENCES feature_flags(key) ON DELETE CASCADE,
  scope                 TEXT NOT NULL CHECK (scope IN ('plan', 'user')),
  scope_id              TEXT NOT NULL,
  enabled               INTEGER NOT NULL DEFAULT 1,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  UNIQUE (flag_key, scope, scope_id)
);

CREATE INDEX IF NOT EXISTS idx_feature_flag_overrides_scope
  ON feature_flag_overrides(flag_key, scope, scope_id);

-- Entity 64: developer_api_keys — SHA-256 hashes only, never plaintext
CREATE TABLE IF NOT EXISTS developer_api_keys (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  key_hash              TEXT NOT NULL UNIQUE,
  key_hint              TEXT NOT NULL,
  scopes                TEXT NOT NULL DEFAULT '["models","chat"]', -- JSON array
  last_used_at          TEXT,
  revoked_at            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_developer_api_keys_user ON developer_api_keys(user_id);

-- Entity 65: developer_request_logs — per-key request/error audit
CREATE TABLE IF NOT EXISTS developer_request_logs (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  api_key_id            TEXT REFERENCES developer_api_keys(id) ON DELETE SET NULL,
  method                TEXT NOT NULL,
  path                  TEXT NOT NULL,
  status_code           INTEGER NOT NULL DEFAULT 200,
  latency_ms            INTEGER NOT NULL DEFAULT 0,
  request_id            TEXT,
  error                 TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_developer_request_logs_user
  ON developer_request_logs(user_id, created_at DESC);

-- Entity 66: developer_tools — SSRF-checked custom HTTPS tools
CREATE TABLE IF NOT EXISTS developer_tools (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  endpoint_url          TEXT NOT NULL,
  http_method           TEXT NOT NULL DEFAULT 'POST' CHECK (http_method IN ('GET', 'POST')),
  headers_encrypted     TEXT,
  parameters_schema     TEXT NOT NULL DEFAULT '{"type":"object","properties":{}}',
  permissions           TEXT NOT NULL DEFAULT '[]', -- JSON array
  is_enabled            INTEGER NOT NULL DEFAULT 1,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  UNIQUE (user_id, name)
);

CREATE INDEX IF NOT EXISTS idx_developer_tools_user ON developer_tools(user_id);

-- Entity 67: developer_webhooks — HMAC-signed event delivery
CREATE TABLE IF NOT EXISTS developer_webhooks (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url                   TEXT NOT NULL,
  events                TEXT NOT NULL DEFAULT '[]', -- JSON array
  secret_encrypted      TEXT NOT NULL,
  is_enabled            INTEGER NOT NULL DEFAULT 1,
  last_status           INTEGER,
  last_error            TEXT,
  last_delivery_at      TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_developer_webhooks_user ON developer_webhooks(user_id);

-- Entity 68: cms_content — announcements, help, policies, prompts, onboarding
CREATE TABLE IF NOT EXISTS cms_content (
  id                    TEXT PRIMARY KEY,
  kind                  TEXT NOT NULL CHECK (kind IN (
                          'announcement', 'help_article', 'policy', 'onboarding',
                          'suggested_prompt', 'default_prompt', 'category')),
  slug                  TEXT NOT NULL,
  title                 TEXT NOT NULL,
  body                  TEXT NOT NULL DEFAULT '',
  metadata              TEXT NOT NULL DEFAULT '{}', -- JSON
  status                TEXT NOT NULL DEFAULT 'published'
                        CHECK (status IN ('draft', 'published', 'archived')),
  sort_order            INTEGER NOT NULL DEFAULT 0,
  published_at          TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  UNIQUE (kind, slug)
);

CREATE INDEX IF NOT EXISTS idx_cms_content_kind ON cms_content(kind, status, sort_order);

-- Entity 69: featured_assistants — CMS moderation of the public directory
CREATE TABLE IF NOT EXISTS featured_assistants (
  assistant_id          TEXT PRIMARY KEY REFERENCES assistants(id) ON DELETE CASCADE,
  featured_by           TEXT REFERENCES users(id) ON DELETE SET NULL,
  category              TEXT,
  position              INTEGER NOT NULL DEFAULT 0,
  featured_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

-- Entity 70: system_alerts — threshold-based abnormal-condition history
CREATE TABLE IF NOT EXISTS system_alerts (
  id                    TEXT PRIMARY KEY,
  severity              TEXT NOT NULL DEFAULT 'warning'
                        CHECK (severity IN ('info', 'warning', 'critical')),
  type                  TEXT NOT NULL,
  message               TEXT NOT NULL,
  metadata              TEXT NOT NULL DEFAULT '{}',
  is_resolved           INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  resolved_at           TEXT
);

CREATE INDEX IF NOT EXISTS idx_system_alerts_open ON system_alerts(is_resolved, created_at DESC);

-- Entity 71: application_logs — bounded operational log for the admin viewer
CREATE TABLE IF NOT EXISTS application_logs (
  id                    TEXT PRIMARY KEY,
  level                 TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warn', 'error')),
  scope                 TEXT NOT NULL DEFAULT 'app',
  message               TEXT NOT NULL,
  metadata              TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_application_logs_level ON application_logs(level, created_at DESC);

-- Entity 72: email_outbox — persistent transactional email delivery record
-- (Sections 23.1 and 23.4). Messages stay readable when no SMTP relay is
-- configured, so a verification link is never silently lost.
CREATE TABLE IF NOT EXISTS email_outbox (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT REFERENCES users(id) ON DELETE SET NULL,
  to_email              TEXT NOT NULL,
  subject               TEXT NOT NULL,
  body                  TEXT NOT NULL,
  category              TEXT NOT NULL DEFAULT 'system',
  status                TEXT NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'sent', 'failed', 'logged')),
  attempts              INTEGER NOT NULL DEFAULT 0,
  max_attempts          INTEGER NOT NULL DEFAULT 3,
  last_error            TEXT,
  transport             TEXT NOT NULL DEFAULT 'dev',
  sent_at               TEXT,
  next_attempt_at       TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_email_outbox_status ON email_outbox(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_outbox_recipient ON email_outbox(to_email, created_at DESC);
