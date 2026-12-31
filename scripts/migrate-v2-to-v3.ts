import {
  migrateAccount,
  object,
  runMigration,
  type MigrationOptions,
  type ServerCredentials,
} from "./migration-common";

function convertV2Change(state: Record<string, unknown>, description: string) {
  const mutation = { ...state };
  if ("key" in state) {
    const { sourceId, ...key } = object(state.key, `${description} key`);
    if ("pluginId" in key)
      throw new Error(`${description}: expected a v2 sourceId`);
    mutation.key = { ...key, pluginId: sourceId };
  }

  switch (state.type) {
    case "library":
      mutation.type = "savedManga";
      if (state.action === "upsert") {
        const payload = object(state.payload, `${description} payload`);
        if ("collectionId" in payload)
          throw new Error(`${description}: expected a v2 library item`);
        mutation.payload = {
          updatesDatetime: state.datetime,
          ...payload,
          collectionId: null,
        };
      }
      break;
    case "plugin":
      if (state.action === "upsert")
        mutation.payload = {
          type: "js",
          ...object(state.payload, `${description} payload`),
        };
      break;
    case "browsableplugin":
      if (state.action === "upsert") {
        const { url, ...payload } = object(
          state.payload,
          `${description} payload`,
        );
        if ("data" in payload)
          throw new Error(`${description}: expected a v2 browsable plugin URL`);
        mutation.payload = { type: "js", ...payload, data: url };
      }
      break;
    case "progress":
      if (state.action === "upsert")
        mutation.payload = {
          chapterIndex: 0,
          chapterCount: 0,
          pageCount: 0,
          recordedDatetime: state.datetime,
          ...object(state.payload, `${description} payload`),
        };
      break;
    default:
      throw new Error(`${description}: unknown v2 change type`);
  }
  return mutation;
}

export function migrateV2ToV3(
  source: ServerCredentials,
  destination: ServerCredentials,
  options: MigrationOptions = {},
) {
  return migrateAccount(source, destination, options, convertV2Change);
}

if (import.meta.main)
  await runMigration("migrate-v2-to-v3.ts", "v2", migrateV2ToV3);
