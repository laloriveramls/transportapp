-- Bole (asistente de la portada): respuestas que el equipo le enseña desde el panel admin (/admin/bole).
-- Complementa a src/bole/knowledge.json. Es aditiva y se crea sola al iniciar la app.
CREATE TABLE IF NOT EXISTS `transporte_bole_knowledge` (
    `id` int NOT NULL AUTO_INCREMENT,
    `keywords` varchar(600) NOT NULL,
    `require_words` varchar(600) NOT NULL DEFAULT '',
    `answer` text NOT NULL,
    `pose` varchar(20) NOT NULL DEFAULT 'ayuda',
    `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
