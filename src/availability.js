"use strict";

// Lugares disponibles de cada salida de una fecha. Lo usan /availability (formulario de reserva)
// y Bole, para que ambos den exactamente el mismo cupo.

const {MAX_TRIP_CAPACITY} = require("./capacity");

/**
 * Salidas (plantillas activas, no especiales) de una fecha y dirección, con su cupo libre.
 * Una salida sin viaje creado cuenta como abierta con todo su cupo. No filtra horas pasadas ni cerradas:
 * eso lo decide quien llama (trip_status trae el estado del viaje).
 */
async function queryAvailability(conn, date, direction) {
    const [rows] = await conn.query(
        `
            SELECT dt.id                      AS template_id,
                   dt.depart_time,
                   dt.capacity_passengers,
                   t.id                       AS trip_id,
                   COALESCE(t.status, 'OPEN') AS trip_status,
                   GREATEST(
                           LEAST(dt.capacity_passengers, ?) - COALESCE(
                                   SUM(
                                           CASE
                                               WHEN r.type = 'PASSENGER'
                                                   AND
                                                    r.status IN ('PENDING_PAYMENT', 'PAY_AT_BOARDING', 'PAID')
                                                   THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                               ELSE 0
                                               END
                                   ),
                                   0
                                                              ),
                           0
                   )                          AS available
            FROM transporte_departure_templates dt
                     LEFT JOIN transporte_trips t
                               ON t.template_id = dt.id
                                   AND t.trip_date = ?
                     LEFT JOIN transporte_reservations r
                               ON r.trip_id = t.id
                     LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                FROM transporte_reservation_passengers
                                GROUP BY reservation_id) rp ON rp.reservation_id = r.id
            WHERE dt.active = 1
              AND dt.special_event_id = 0
              AND dt.direction = ?
            GROUP BY dt.id, dt.depart_time, dt.capacity_passengers, t.id, t.status
            ORDER BY dt.depart_time
        `,
        [MAX_TRIP_CAPACITY, String(date), String(direction)]
    );
    return rows;
}

module.exports = {queryAvailability};
