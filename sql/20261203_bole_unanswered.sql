-- Bole (asistente de la portada): preguntas que no supo responder, para que el admin las revise
-- y agregue la respuesta en src/bole/knowledge.json. Es aditiva y se crea sola al iniciar la app.
CREATE TABLE IF NOT EXISTS `transporte_bole_unanswered` (
    `id` int NOT NULL AUTO_INCREMENT,
    `norm` varchar(190) NOT NULL,
    `question` varchar(300) NOT NULL,
    `hits` int NOT NULL DEFAULT 1,
    `resolved` tinyint(1) NOT NULL DEFAULT 0,
    `first_seen` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `last_seen` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_bole_norm` (`norm`),
    KEY `idx_bole_resolved_hits` (`resolved`, `hits`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
