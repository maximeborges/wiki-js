-- The settings of the plugins a site runs, under `plugins` in its config: `{ <key>: { isEnabled,
-- order, config } }`. Empty -- no plugin is enabled on a site until an administrator turns it on
-- there, so nothing a reader is shown changes. See `helpers/plugins.ts`.
--
-- A data migration because a site's settings are read back from the `config` JSONB column verbatim,
-- so a key added in the code is missing from every site that already exists.
--
-- Only where the key is absent, so that running it again changes nothing.
UPDATE "sites"
SET "config" = jsonb_set("config", '{plugins}', '{}'::jsonb, true)
WHERE "config" -> 'plugins' IS NULL;
