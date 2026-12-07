-- 0011_notifications_and_deliveries.sql
-- Tablas y columnas requeridas para T090: Servicio de notificaciones multicanal (in-app y correo SMTP)

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS type VARCHAR(64) NOT NULL DEFAULT 'info';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS link VARCHAR(255);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS notification_deliveries (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    notification_id VARCHAR(64) NOT NULL,
    channel VARCHAR(32) NOT NULL, -- 'in_app' | 'email'
    recipient VARCHAR(255) NOT NULL, -- user_id o email
    status VARCHAR(32) NOT NULL DEFAULT 'QUEUED', -- 'QUEUED' | 'SENT' | 'DELIVERED' | 'BOUNCED' | 'FAILED'
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    sent_at BIGINT,
    delivered_at BIGINT,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_delivery_notif FOREIGN KEY (tenant_id, notification_id) REFERENCES notifications(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notification_preferences (
    tenant_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    email_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    in_app_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    categories JSONB NOT NULL DEFAULT '{"retro":true,"recordatorio":true,"intervencion":true,"horario":true,"info":true}',
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, user_id),
    CONSTRAINT fk_pref_user FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);
