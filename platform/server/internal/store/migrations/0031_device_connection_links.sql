ALTER TABLE device_codes ADD COLUMN connection_link BOOLEAN NOT NULL DEFAULT FALSE, ADD COLUMN connection_hash CHAR(64), ADD COLUMN connection_sealed BYTEA;
CREATE UNIQUE INDEX idx_device_connection_hash ON device_codes (connection_hash) WHERE connection_hash IS NOT NULL;
