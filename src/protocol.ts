import { t, type Static } from "elysia";
import { TypeCompiler } from "elysia/type-system";

const id = t.String({ minLength: 1, maxLength: 512 });

const pluginKey = t.Object({ pluginId: id }, { additionalProperties: false });

const mangaKey = t.Object(
  { pluginId: id, mangaId: id },
  { additionalProperties: false },
);

const readingTimeKey = t.Object(
  {
    pluginId: id,
    mangaId: id,
    hour: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  },
  { additionalProperties: false },
);

const collectionKey = t.Object({ id }, { additionalProperties: false });

const datetime = t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

const common = {
  operationId: t.String({ minLength: 1, maxLength: 128 }),
  datetime,
};

const pluginPayload = t.Object(
  {
    url: t.String({ format: "uri", maxLength: 16384 }),
    type: t.String({ maxLength: 64 }),
  },
  { additionalProperties: false },
);

const browsablePluginPayload = t.Object(
  {
    data: t.String({ maxLength: 16384 }),
    type: t.String({ maxLength: 64 }),
  },
  { additionalProperties: false },
);

const latestChapterSchema = t.Object(
  {
    id,
    title: t.Optional(t.String({ maxLength: 1024 })),
    locked: t.Optional(t.Boolean()),
  },
  { additionalProperties: false },
);
export type LatestChapter = Static<typeof latestChapterSchema>;

const savedMangaPayload = t.Object(
  {
    updates: t.Boolean(),
    updatesDatetime: datetime,
    latestChapter: latestChapterSchema,
    collectionId: t.Optional(t.Union([id, t.Null()])),
  },
  { additionalProperties: false },
);

const collectionPayload = t.Object(
  {
    name: t.Optional(t.Union([t.String({ maxLength: 1024 }), t.Null()])),
    icon: t.Optional(t.Union([t.String({ maxLength: 16384 }), t.Null()])),
    color: t.Optional(t.Union([t.String({ maxLength: 64 }), t.Null()])),
    isPrivate: t.Optional(t.Union([t.Boolean(), t.Null()])),
    order: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  },
  { additionalProperties: false },
);

const progressPayload = t.Object(
  {
    chapterId: id,
    chapterTitle: t.Union([t.String({ maxLength: 1024 }), t.Null()]),
    chapterIndex: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    chapterCount: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    page: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    pageCount: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    recordedDatetime: datetime,
  },
  { additionalProperties: false },
);

const readingTimePayload = t.Object(
  {
    duration: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  },
  { additionalProperties: false },
);

const mutationSchema = t.Union([
  t.Object(
    {
      ...common,
      type: t.Literal("plugin"),
      action: t.Literal("upsert"),
      key: pluginKey,
      payload: pluginPayload,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("browsableplugin"),
      action: t.Literal("upsert"),
      key: pluginKey,
      payload: browsablePluginPayload,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("savedManga"),
      action: t.Literal("upsert"),
      key: mangaKey,
      payload: savedMangaPayload,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("collection"),
      action: t.Literal("upsert"),
      key: collectionKey,
      payload: collectionPayload,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("progress"),
      action: t.Literal("upsert"),
      key: mangaKey,
      payload: progressPayload,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("readingTime"),
      action: t.Literal("upsert"),
      key: readingTimeKey,
      payload: readingTimePayload,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("readingTime"),
      action: t.Literal("add"),
      key: readingTimeKey,
      payload: readingTimePayload,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("plugin"),
      action: t.Literal("delete"),
      key: pluginKey,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("browsableplugin"),
      action: t.Literal("delete"),
      key: pluginKey,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Union([t.Literal("savedManga"), t.Literal("progress")]),
      action: t.Literal("delete"),
      key: mangaKey,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("collection"),
      action: t.Literal("delete"),
      key: collectionKey,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Literal("readingTime"),
      action: t.Literal("delete"),
      key: readingTimeKey,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...common,
      type: t.Union([t.Literal("progress"), t.Literal("readingTime")]),
      action: t.Literal("clear"),
    },
    { additionalProperties: false },
  ),
]);

export const mutationValidator = TypeCompiler.Compile(mutationSchema);

export type Mutation = Static<typeof mutationSchema>;

type State<T> = T extends { action: "add" }
  ? never
  : T extends unknown
    ? Omit<T, "operationId">
    : never;

export type Change = State<Mutation> & { revision: string };

export type Result = {
  operationId: string | null;
  status: "applied" | "ignored" | "invalid";
  revision?: string;
  current?: Change;
};

export type Target =
  | { type: "plugin" | "browsableplugin"; key: { pluginId: string } }
  | { type: "collection"; key: { id: string } }
  | {
      type: "savedManga" | "progress";
      key: { pluginId: string; mangaId: string };
    }
  | {
      type: "readingTime";
      key: { pluginId: string; mangaId: string; hour: number };
    };

export const syncRequestSchema = (pageSize: number, maxMutations: number) =>
  t.Object(
    {
      cursor: t.Union([t.String({ maxLength: 2048 }), t.Null()]),
      limit: t.Optional(t.Integer({ minimum: 1, maximum: pageSize })),
      // Validate mutations separately so one invalid entry doesn't reject the batch.
      mutations: t.Array(t.Unknown(), { maxItems: maxMutations }),
    },
    { additionalProperties: false },
  );

export type SyncRequest = Static<ReturnType<typeof syncRequestSchema>>;

const snapshotChapter = t.Object(
  {
    ...latestChapterSchema.properties,
    localizations: t.Optional(
      t.Record(
        t.String(),
        t.Object(
          { title: t.Optional(t.String()) },
          { additionalProperties: false },
        ),
      ),
    ),
  },
  { additionalProperties: false },
);

const mangaFields = {
  title: t.Optional(t.String()),
  cover: t.Optional(t.String()),
  status: t.Optional(t.Union([t.Literal(0), t.Literal(1), t.Literal(2)])),
  latestChapter: t.Optional(snapshotChapter),
  meta: t.Optional(t.String()),
};

const mangaSnapshot = t.Object(
  {
    id,
    ...mangaFields,
    localizations: t.Optional(
      t.Record(
        t.String(),
        t.Object(mangaFields, { additionalProperties: false }),
      ),
    ),
  },
  { additionalProperties: false },
);

const mangaSnapshotEntry = t.Object(
  { pluginId: id, manga: mangaSnapshot },
  { additionalProperties: false },
);

export type MangaKey = Static<typeof mangaKey>;
export type MangaSnapshot = Static<typeof mangaSnapshot>;
export type MangaSnapshotEntry = Static<typeof mangaSnapshotEntry>;

export const updateMangaSnapshotsSchema = (maxItems: number) =>
  t.Array(mangaSnapshotEntry, { maxItems });

export const fetchMangaSnapshotsSchema = (maxItems: number) =>
  t.Array(mangaKey, { maxItems });

export class SyncError extends Error {}
