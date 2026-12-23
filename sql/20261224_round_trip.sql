-- Ida y vuelta: dos reservas (tramos) ligadas por un grupo. Un solo pago cubre ambas.
-- La aplicación aplica esta migración sola al iniciar (src/db/migrations.js); este archivo es la referencia.
ALTER TABLE transporte_reservations
    ADD COLUMN round_trip_group VARCHAR(40) NULL DEFAULT NULL,
    ADD COLUMN round_trip_leg   VARCHAR(4)  NULL DEFAULT NULL,
    ADD INDEX idx_reservations_round_trip_group (round_trip_group);
