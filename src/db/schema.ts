import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

import type { LatestChapter, MangaSnapshot } from "../protocol";

export const accounts = sqliteTable("accounts", {
  account: text().primaryKey(),
  revision: integer().notNull().default(0),
  progressClearDatetime: integer("progress_clear_datetime"),
  progressClearRevision: integer("progress_clear_revision"),
  readingTimeClearDatetime: integer("reading_time_clear_datetime"),
  readingTimeClearRevision: integer("reading_time_clear_revision"),
});

const itemColumns = () => ({
  account: text().notNull(),
  pluginId: text("plugin_id").notNull(),
  revision: integer().notNull(),
  datetime: integer().notNull(),
  deleted: integer({ mode: "boolean" }).notNull(),
});

export const plugins = sqliteTable(
  "plugins",
  {
    ...itemColumns(),
    url: text(),
    type: text(),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.pluginId] }),
    index("plugins_sync").on(table.account, table.revision),
  ],
);

export const browsableplugins = sqliteTable(
  "browsableplugins",
  {
    ...itemColumns(),
    data: text(),
    type: text(),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.pluginId] }),
    index("browsableplugins_sync").on(table.account, table.revision),
  ],
);

export const savedManga = sqliteTable(
  "saved_manga",
  {
    ...itemColumns(),
    mangaId: text("manga_id").notNull(),
    collectionId: text("collection_id"),
    updates: integer({ mode: "boolean" }),
    updatesDatetime: integer("updates_datetime"),
    latestChapter: text("latest_chapter", {
      mode: "json",
    }).$type<LatestChapter>(),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.pluginId, table.mangaId] }),
    index("saved_manga_sync").on(table.account, table.revision),
  ],
);

export const collections = sqliteTable(
  "collections",
  {
    ...itemColumns(),
    id: text().notNull(),
    name: text(),
    icon: text(),
    color: text(),
    isPrivate: integer("is_private", { mode: "boolean" }),
    order: integer(),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.id] }),
    index("collections_sync").on(table.account, table.revision),
  ],
);

export const mangaSnapshots = sqliteTable(
  "manga_snapshots",
  {
    account: text().notNull(),
    pluginId: text("plugin_id").notNull(),
    mangaId: text("manga_id").notNull(),
    data: text({ mode: "json" }).$type<MangaSnapshot>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.pluginId, table.mangaId] }),
  ],
);

export const progress = sqliteTable(
  "progress",
  {
    ...itemColumns(),
    mangaId: text("manga_id").notNull(),
    chapterId: text("chapter_id"),
    chapterTitle: text("chapter_title"),
    chapterIndex: integer("chapter_index"),
    chapterCount: integer("chapter_count"),
    page: integer(),
    pageCount: integer("page_count"),
    recordedDatetime: integer("recorded_datetime"),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.pluginId, table.mangaId] }),
    index("progress_sync").on(table.account, table.revision),
  ],
);

export const readingTime = sqliteTable(
  "reading_time",
  {
    ...itemColumns(),
    mangaId: text("manga_id").notNull(),
    hour: integer().notNull(),
    duration: integer(),
  },
  (table) => [
    primaryKey({
      columns: [table.account, table.pluginId, table.mangaId, table.hour],
    }),
    index("reading_time_sync").on(table.account, table.revision),
  ],
);
