/* eslint-disable camelcase */

/**
 * Demo mode: one row per throwaway demo application. Its presence is what marks
 * an application as a demo one, so cleanup and the event cap key off this table.
 *
 * The token is a random capability: knowing it is what allows changing the mode,
 * i.e. how the built-in receiver responds.
 */

exports.shorthands = undefined;

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE demo_sessions (
      token          text PRIMARY KEY,
      application_id uuid NOT NULL UNIQUE REFERENCES applications(id) ON DELETE CASCADE,
      endpoint_id    uuid NOT NULL UNIQUE REFERENCES endpoints(id) ON DELETE CASCADE,
      mode           text NOT NULL DEFAULT '200'
                       CHECK (mode IN ('200', '500', '429', 'timeout')),
      created_at     timestamptz NOT NULL DEFAULT now()
    );
  `);
};

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
exports.down = (pgm) => {
  pgm.sql('DROP TABLE IF EXISTS demo_sessions;');
};
