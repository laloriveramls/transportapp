-- Bole: uso del asistente (sin guardar lo que escribe la gente). Cada renglón es un evento anónimo:
-- open = abrió el chat, msg = un mensaje contestado, flow_start / flow_done = reserva guiada iniciada / enviada.
-- Es aditiva y se crea sola al iniciar la app.
CREATE TABLE IF NOT EXISTS `transporte_bole_events` (
    `id` bigint NOT NULL AUTO_INCREMENT,
    `created_at` datetime NOT NULL,
    `kind` varchar(12) NOT NULL,
    `sid` varchar(16) NOT NULL DEFAULT '',
    `intent` varchar(20) NOT NULL DEFAULT '',
    `lang` varchar(2) NOT NULL DEFAULT 'es',
    `outcome` varchar(12) NOT NULL DEFAULT '',
    PRIMARY KEY (`id`),
    KEY `idx_bole_events_when` (`created_at`, `kind`),
    KEY `idx_bole_events_sid` (`sid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
