import {
  migrateAccount,
  runMigration,
  type MigrationOptions,
  type ServerCredentials,
} from "./migration-common";

export function migrateV3ToV3(
  source: ServerCredentials,
  destination: ServerCredentials,
  options: MigrationOptions = {},
) {
  return migrateAccount(source, destination, options);
}

if (import.meta.main)
  await runMigration("migrate-v3-to-v3.ts", "v3", migrateV3ToV3);
