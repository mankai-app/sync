import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { createApp } from "../src/app";
import { loadConfig, type Config } from "../src/config";
import { SyncError, type Mutation } from "../src/protocol";
import { createStore } from "../src/store";

const secret = "test-secret-with-at-least-thirty-two-characters";
const migrationsFolder = join(import.meta.dir, "../drizzle");
const datetime = (seconds: number) => Date.UTC(2026, 9, 5, 4, 0, seconds);
const progress = (
  operationId: string,
  seconds: number,
  mangaId = "manga-1",
  counts = { chapterIndex: 0, chapterCount: 0, pageCount: 0 },
  recordedDatetime = datetime(seconds),
): Extract<Mutation, { type: "progress"; action: "upsert" }> => ({
  operationId,
  type: "progress",
  action: "upsert",
  datetime: datetime(seconds),
  key: { pluginId: "source-1", mangaId },
  payload: {
    chapterId: "chapter-1",
    chapterTitle: null,
    ...counts,
    page: seconds,
    recordedDatetime,
  },
});
const clear = (operationId: string, seconds: number): Mutation => ({
  operationId,
  type: "progress",
  action: "clear",
  datetime: datetime(seconds),
});
const plugin = (
  operationId: string,
  seconds: number,
): Extract<Mutation, { type: "plugin"; action: "upsert" }> => ({
  operationId,
  type: "plugin",
  action: "upsert",
  datetime: datetime(seconds),
  key: { pluginId: "source-1" },
  payload: { url: "https://example.com/plugin?token=portable", type: "js" },
});

const browsablePlugin = (
  operationId: string,
  seconds: number,
): Extract<Mutation, { type: "browsableplugin"; action: "upsert" }> => ({
  ...plugin(operationId, seconds),
  type: "browsableplugin",
  payload: { data: '{"slug":"catalog"}', type: "custom" },
});
const readingTimeUpsert = (
  operationId: string,
  seconds: number,
  duration: number,
  hour = 497000,
  mangaId = "manga-1",
): Extract<Mutation, { type: "readingTime"; action: "upsert" }> => ({
  operationId,
  type: "readingTime",
  action: "upsert",
  datetime: datetime(seconds),
  key: { pluginId: "source-1", mangaId, hour },
  payload: { duration },
});
const readingTimeAdd = (
  operationId: string,
  seconds: number,
  duration: number,
  hour = 497000,
  mangaId = "manga-1",
): Extract<Mutation, { type: "readingTime"; action: "add" }> => ({
  operationId,
  type: "readingTime",
  action: "add",
  datetime: datetime(seconds),
  key: { pluginId: "source-1", mangaId, hour },
  payload: { duration },
});
const readingTimeDelete = (
  operationId: string,
  seconds: number,
  hour = 497000,
  mangaId = "manga-1",
): Extract<Mutation, { type: "readingTime"; action: "delete" }> => ({
  operationId,
  type: "readingTime",
  action: "delete",
  datetime: datetime(seconds),
  key: { pluginId: "source-1", mangaId, hour },
});
const readingTimeClear = (operationId: string, seconds: number): Mutation => ({
  operationId,
  type: "readingTime",
  action: "clear",
  datetime: datetime(seconds),
});

describe("sync protocol", () => {
  let store: ReturnType<typeof createStore>;
  beforeEach(() => {
    store = createStore(":memory:", secret);
  });
  afterEach(() => {
    store.close();
  });
  const pull = (
    mutations: unknown[] = [],
    cursor: string | null = null,
    limit = 100,
    account = "reader",
  ) => store.sync(account, { cursor, limit, mutations }, 100);

  test.each(["plugin", "browsableplugin"] as const)(
    "%s preserves string payload types through conflicts, deletes, and restores",
    (type) => {
      const create = type === "plugin" ? plugin : browsablePlugin;
      const original = create("original", 1);
      const updated = create("updated", 2);
      updated.payload.type = "updated";
      const batch = pull([original, updated, original]);
      expect(batch.results.map((result) => result.status)).toEqual([
        "applied",
        "applied",
        "ignored",
      ]);
      expect(batch.changes).toMatchObject([
        { type, action: "upsert", payload: updated.payload, revision: "2" },
      ]);
      expect(pull([original]).results[0]?.current).toMatchObject({
        type,
        payload: updated.payload,
        revision: "2",
      });
      const deletion = {
        operationId: "delete",
        type,
        action: "delete",
        datetime: updated.datetime,
        key: updated.key,
      };
      const deleted = pull([deletion, updated, deletion]);
      expect(deleted.results.map((result) => result.status)).toEqual([
        "applied",
        "ignored",
        "ignored",
      ]);
      expect(deleted.changes).toMatchObject([
        { type, action: "delete", revision: "3" },
      ]);
      expect(deleted.changes[0]).not.toHaveProperty("payload");
      expect(pull([updated]).results[0]?.current?.action).toBe("delete");
      expect(
        pull([{ ...updated, datetime: datetime(3) }]).changes,
      ).toMatchObject([
        { type, action: "upsert", payload: updated.payload, revision: "4" },
      ]);
      expect(pull([], null, 100, "other").changes).toEqual([]);
    },
  );

  test.each(["plugin", "browsableplugin"] as const)(
    "%s requires a string payload type and a plugin ID",
    (type) => {
      const item = (type === "plugin" ? plugin : browsablePlugin)("invalid", 1);
      const { type: _type, ...payload } = item.payload;
      const invalid = [
        { ...item, payload },
        ...[null, 1, true, {}].map((value) => ({
          ...item,
          payload: { ...item.payload, type: value },
        })),
        { ...item, payload: { url: "invalid", data: 1, type: "custom" } },
        { ...item, key: { sourceId: item.key.pluginId } },
        { ...item, key: { ...item.key, mangaId: "extra" } },
        { ...item, action: "clear" },
      ];
      expect(pull(invalid).results.map((result) => result.status)).toEqual(
        invalid.map(() => "invalid"),
      );
      expect(pull().changes).toEqual([]);
      expect(
        pull([{ ...item, payload: { ...item.payload, type: "" } }]).results[0]
          ?.status,
      ).toBe("applied");
    },
  );

  test("plugin kinds with the same plugin ID stay independent across global pages", () => {
    const page1 = pull(
      [
        plugin("plugin", 1),
        browsablePlugin("browsable", 1),
        progress("progress", 1),
      ],
      null,
      1,
    );
    expect(page1.changes).toMatchObject([{ type: "plugin", revision: "1" }]);
    expect(page1.hasMore).toBe(true);
    const page2 = pull([], page1.nextCursor, 1);
    expect(page2.changes).toMatchObject([
      { type: "browsableplugin", revision: "2", payload: { type: "custom" } },
    ]);
    expect(page2.hasMore).toBe(true);
    const page3 = pull([], page2.nextCursor, 1);
    expect(page3.changes).toMatchObject([{ type: "progress", revision: "3" }]);
    expect(page3.hasMore).toBe(false);
    const removed = pull([
      {
        operationId: "remove-browsable",
        type: "browsableplugin",
        action: "delete",
        key: { pluginId: "source-1" },
        datetime: datetime(2),
      },
    ]);
    expect(
      removed.changes.map((change) => [change.type, change.action]),
    ).toEqual([
      ["plugin", "upsert"],
      ["progress", "upsert"],
      ["browsableplugin", "delete"],
    ]);
  });

  test("collections page with saved manga, resolve conflicts, and stay account-scoped", () => {
    const collection = {
      operationId: "collection",
      type: "collection",
      action: "upsert",
      datetime: datetime(1),
      key: { id: "favorites" },
      payload: { name: "Favorites", icon: "star", order: 0 },
    };
    const item = {
      operationId: "saved-manga",
      type: "savedManga",
      action: "upsert",
      datetime: datetime(2),
      key: { pluginId: "source-1", mangaId: "manga-1" },
      payload: {
        updates: true,
        updatesDatetime: datetime(2),
        latestChapter: { id: "chapter-1" },
        collectionId: "favorites",
      },
    };

    const first = pull([collection, item], null, 1);
    expect(first.results.map(({ status }) => status)).toEqual([
      "applied",
      "applied",
    ]);
    expect(first.changes).toMatchObject([
      {
        type: "collection",
        key: collection.key,
        payload: collection.payload,
        revision: "1",
      },
    ]);
    const second = pull([], first.nextCursor, 1);
    expect(second.changes).toMatchObject([
      {
        type: "savedManga",
        payload: { collectionId: "favorites" },
        revision: "2",
      },
    ]);
    expect(second.hasMore).toBe(false);
    expect(pull([], null, 100, "other").changes).toEqual([]);

    const { payload: _payload, ...collectionKey } = collection;
    const { collectionId: _collectionId, ...defaultPayload } = item.payload;
    const moved = pull(
      [
        { ...item, datetime: datetime(3), payload: defaultPayload },
        {
          ...item,
          datetime: datetime(4),
          payload: { ...item.payload, collectionId: "" },
        },
        { ...collectionKey, action: "delete" },
        collection,
      ],
      second.nextCursor,
    );
    expect(moved.results.map(({ status }) => status)).toEqual([
      "applied",
      "invalid",
      "applied",
      "ignored",
    ]);
    expect(moved.results[3]?.current).toMatchObject({
      action: "delete",
      revision: "4",
    });
    expect(moved.changes).toMatchObject([
      { type: "savedManga", payload: { collectionId: null } },
      { type: "collection", action: "delete", key: collection.key },
    ]);
    expect(pull([collection], null, 100, "other").results[0]?.status).toBe(
      "applied",
    );
  });

  test("collections require order and support optional name, icon, color, and isPrivate fields", () => {
    const upsert = (
      operationId: string,
      seconds: number,
      payload: unknown,
      key: unknown = { id: "private-list" },
    ) => ({
      operationId,
      type: "collection",
      action: "upsert",
      datetime: datetime(seconds),
      key,
      payload,
    });

    const invalid = [
      upsert("empty-id", 1, { order: 0 }, { id: "" }),
      upsert("missing-id", 1, { order: 0 }, {}),
      upsert("missing-order", 1, {}),
      upsert("null-order", 1, { order: null }),
      upsert("bad-name", 1, { name: 123, order: 0 }),
      upsert("bad-icon", 1, { icon: false, order: 0 }),
      upsert("bad-color", 1, { color: 42, order: 0 }),
      upsert("oversized-color", 1, { color: "x".repeat(65), order: 0 }),
      upsert("bad-is-private", 1, { isPrivate: "true", order: 0 }),
      upsert("negative-order", 1, { order: -1 }),
      upsert("float-order", 1, { order: 1.5 }),
      upsert("unsafe-order", 1, { order: Number.MAX_SAFE_INTEGER + 1 }),
      upsert("nan-order", 1, { order: Number.NaN }),
      upsert("infinity-order", 1, { order: Number.POSITIVE_INFINITY }),
      upsert("string-order", 1, { order: "1" }),
      upsert("boolean-order", 1, { order: true }),
      upsert("extra-field", 1, { order: 0, extra: "nope" }),
    ];
    expect(pull(invalid).results.map(({ status }) => status)).toEqual(
      invalid.map(() => "invalid"),
    );
    expect(pull().changes).toEqual([]);

    const minimal = pull([upsert("minimal", 1, { order: 0 })]);
    expect(minimal.results[0]?.status).toBe("applied");
    expect(minimal.changes).toEqual([
      {
        type: "collection",
        action: "upsert",
        revision: "1",
        datetime: datetime(1),
        key: { id: "private-list" },
        payload: {
          name: null,
          icon: null,
          color: null,
          isPrivate: null,
          order: 0,
        },
      },
    ]);

    const fullPayload = {
      name: "Secret",
      icon: "lock",
      color: "#ff00aa",
      isPrivate: true,
      order: 1,
    };
    const full = pull([upsert("full", 2, fullPayload)], minimal.nextCursor);
    expect(full.changes).toMatchObject([
      {
        type: "collection",
        action: "upsert",
        revision: "2",
        payload: fullPayload,
      },
    ]);

    const partial = pull(
      [upsert("partial", 3, { color: "blue", isPrivate: false, order: 42 })],
      full.nextCursor,
    );
    expect(partial.changes).toMatchObject([
      {
        type: "collection",
        action: "upsert",
        revision: "3",
        payload: {
          name: null,
          icon: null,
          color: "blue",
          isPrivate: false,
          order: 42,
        },
      },
    ]);

    const cleared = pull(
      [
        upsert("cleared", 4, {
          name: null,
          icon: null,
          color: null,
          isPrivate: null,
          order: Number.MAX_SAFE_INTEGER,
        }),
      ],
      partial.nextCursor,
    );
    expect(cleared.changes).toMatchObject([
      {
        type: "collection",
        action: "upsert",
        revision: "4",
        payload: {
          name: null,
          icon: null,
          color: null,
          isPrivate: null,
          order: Number.MAX_SAFE_INTEGER,
        },
      },
    ]);
  });

  test("savedManga requires updatesDatetime as a non-negative safe integer", () => {
    const upsert = (
      operationId: string,
      seconds: number,
      payload: Record<string, unknown>,
    ) => ({
      operationId,
      type: "savedManga",
      action: "upsert",
      datetime: datetime(seconds),
      key: { pluginId: "source-1", mangaId: "manga-1" },
      payload: {
        updates: true,
        latestChapter: { id: "chapter-1" },
        ...payload,
      },
    });

    const invalid = [
      upsert("omitted", 1, {}),
      upsert("null", 1, { updatesDatetime: null }),
      upsert("negative", 1, { updatesDatetime: -1 }),
      upsert("float", 1, { updatesDatetime: 1.5 }),
      upsert("unsafe", 1, { updatesDatetime: Number.MAX_SAFE_INTEGER + 1 }),
      upsert("nan", 1, { updatesDatetime: Number.NaN }),
      upsert("infinity", 1, { updatesDatetime: Number.POSITIVE_INFINITY }),
      upsert("neg-infinity", 1, {
        updatesDatetime: Number.NEGATIVE_INFINITY,
      }),
      upsert("string", 1, { updatesDatetime: String(datetime(1)) }),
      upsert("boolean", 1, { updatesDatetime: true }),
      upsert("object", 1, { updatesDatetime: {} }),
    ];
    expect(pull(invalid).results.map(({ status }) => status)).toEqual(
      invalid.map(() => "invalid"),
    );
    expect(pull().changes).toEqual([]);

    const zero = pull([
      upsert("zero", 1, { updates: false, updatesDatetime: 0 }),
    ]);
    expect(zero.results[0]?.status).toBe("applied");
    expect(zero.changes).toEqual([
      {
        type: "savedManga",
        action: "upsert",
        revision: "1",
        datetime: datetime(1),
        key: { pluginId: "source-1", mangaId: "manga-1" },
        payload: {
          updates: false,
          updatesDatetime: 0,
          latestChapter: { id: "chapter-1" },
          collectionId: null,
        },
      },
    ]);

    const updated = pull(
      [upsert("updated", 5, { updates: true, updatesDatetime: datetime(3) })],
      zero.nextCursor,
    );
    expect(updated.changes).toMatchObject([
      {
        type: "savedManga",
        action: "upsert",
        revision: "2",
        datetime: datetime(5),
        payload: { updates: true, updatesDatetime: datetime(3) },
      },
    ]);

    const max = pull(
      [
        upsert("max", 6, {
          updates: true,
          updatesDatetime: Number.MAX_SAFE_INTEGER,
        }),
      ],
      updated.nextCursor,
    );
    expect(max.changes).toMatchObject([
      {
        type: "savedManga",
        action: "upsert",
        revision: "3",
        payload: { updatesDatetime: Number.MAX_SAFE_INTEGER },
      },
    ]);
  });

  test("progress requires chapterIndex, chapterCount, pageCount, and recordedDatetime non-negative safe integers", () => {
    const upsert = (
      operationId: string,
      seconds: number,
      payload: Record<string, unknown>,
    ) => ({
      operationId,
      type: "progress",
      action: "upsert",
      datetime: datetime(seconds),
      key: { pluginId: "source-1", mangaId: "manga-1" },
      payload: {
        chapterId: "chapter-1",
        chapterTitle: null,
        page: seconds,
        ...payload,
      },
    });

    const valid = {
      chapterIndex: 0,
      chapterCount: 10,
      pageCount: 20,
      recordedDatetime: datetime(1),
    };
    const invalid = [
      upsert("omitted-all", 1, {}),
      upsert("omitted-chapterIndex", 1, {
        chapterCount: 10,
        pageCount: 20,
        recordedDatetime: datetime(1),
      }),
      upsert("omitted-chapterCount", 1, {
        chapterIndex: 0,
        pageCount: 20,
        recordedDatetime: datetime(1),
      }),
      upsert("omitted-pageCount", 1, {
        chapterIndex: 0,
        chapterCount: 10,
        recordedDatetime: datetime(1),
      }),
      upsert("omitted-recordedDatetime", 1, {
        chapterIndex: 0,
        chapterCount: 10,
        pageCount: 20,
      }),
      upsert("null-chapterIndex", 1, { ...valid, chapterIndex: null }),
      upsert("null-chapterCount", 1, { ...valid, chapterCount: null }),
      upsert("null-pageCount", 1, { ...valid, pageCount: null }),
      upsert("null-recordedDatetime", 1, { ...valid, recordedDatetime: null }),
      upsert("negative-chapterIndex", 1, { ...valid, chapterIndex: -1 }),
      upsert("negative-chapterCount", 1, { ...valid, chapterCount: -1 }),
      upsert("negative-pageCount", 1, { ...valid, pageCount: -1 }),
      upsert("negative-recordedDatetime", 1, {
        ...valid,
        recordedDatetime: -1,
      }),
      upsert("float-chapterIndex", 1, { ...valid, chapterIndex: 1.5 }),
      upsert("float-chapterCount", 1, { ...valid, chapterCount: 1.5 }),
      upsert("float-pageCount", 1, { ...valid, pageCount: 1.5 }),
      upsert("float-recordedDatetime", 1, { ...valid, recordedDatetime: 1.5 }),
      upsert("unsafe-pageCount", 1, {
        ...valid,
        pageCount: Number.MAX_SAFE_INTEGER + 1,
      }),
      upsert("unsafe-recordedDatetime", 1, {
        ...valid,
        recordedDatetime: Number.MAX_SAFE_INTEGER + 1,
      }),
      upsert("nan", 1, { ...valid, pageCount: Number.NaN }),
      upsert("nan-recordedDatetime", 1, {
        ...valid,
        recordedDatetime: Number.NaN,
      }),
      upsert("infinity", 1, {
        ...valid,
        chapterCount: Number.POSITIVE_INFINITY,
      }),
      upsert("neg-infinity", 1, {
        ...valid,
        chapterIndex: Number.NEGATIVE_INFINITY,
      }),
      upsert("string", 1, { ...valid, pageCount: "20" }),
      upsert("string-recordedDatetime", 1, {
        ...valid,
        recordedDatetime: String(datetime(1)),
      }),
      upsert("boolean", 1, { ...valid, chapterIndex: true }),
      upsert("object", 1, { ...valid, chapterCount: {} }),
      upsert("legacy-percentage", 1, { ...valid, percentage: 0.5 }),
      upsert("extra", 1, { ...valid, extra: 1 }),
    ];
    expect(pull(invalid).results.map(({ status }) => status)).toEqual(
      invalid.map(() => "invalid"),
    );
    expect(pull().changes).toEqual([]);

    const zero = pull([
      upsert("zero", 1, {
        chapterIndex: 0,
        chapterCount: 0,
        pageCount: 0,
        recordedDatetime: 0,
      }),
    ]);
    expect(zero.results[0]?.status).toBe("applied");
    expect(zero.changes).toEqual([
      {
        type: "progress",
        action: "upsert",
        revision: "1",
        datetime: datetime(1),
        key: { pluginId: "source-1", mangaId: "manga-1" },
        payload: {
          chapterId: "chapter-1",
          chapterTitle: null,
          chapterIndex: 0,
          chapterCount: 0,
          page: 1,
          pageCount: 0,
          recordedDatetime: 0,
        },
      },
    ]);

    const mid = pull(
      [
        upsert("mid", 2, {
          chapterIndex: 12,
          chapterCount: 100,
          pageCount: 24,
          recordedDatetime: datetime(1),
        }),
      ],
      zero.nextCursor,
    );
    expect(mid.changes).toMatchObject([
      {
        type: "progress",
        action: "upsert",
        revision: "2",
        datetime: datetime(2),
        payload: {
          chapterIndex: 12,
          chapterCount: 100,
          page: 2,
          pageCount: 24,
          recordedDatetime: datetime(1),
        },
      },
    ]);

    const max = pull(
      [
        upsert("max", 3, {
          chapterIndex: Number.MAX_SAFE_INTEGER,
          chapterCount: Number.MAX_SAFE_INTEGER,
          pageCount: Number.MAX_SAFE_INTEGER,
          recordedDatetime: Number.MAX_SAFE_INTEGER,
        }),
      ],
      mid.nextCursor,
    );
    expect(max.changes).toMatchObject([
      {
        type: "progress",
        action: "upsert",
        revision: "3",
        payload: {
          chapterIndex: Number.MAX_SAFE_INTEGER,
          chapterCount: Number.MAX_SAFE_INTEGER,
          page: 3,
          pageCount: Number.MAX_SAFE_INTEGER,
          recordedDatetime: Number.MAX_SAFE_INTEGER,
        },
      },
    ]);
  });

  test("readingTime supports upsert, delete, restore, key isolation, and account isolation", () => {
    const first = pull([
      readingTimeUpsert("hour-1", 10, 120, 497000),
      readingTimeUpsert("hour-2", 10, 45, 497001),
    ]);
    expect(first.results.map((result) => result.status)).toEqual([
      "applied",
      "applied",
    ]);
    expect(first.changes).toEqual([
      {
        type: "readingTime",
        action: "upsert",
        revision: "1",
        datetime: datetime(10),
        key: { pluginId: "source-1", mangaId: "manga-1", hour: 497000 },
        payload: { duration: 120 },
      },
      {
        type: "readingTime",
        action: "upsert",
        revision: "2",
        datetime: datetime(10),
        key: { pluginId: "source-1", mangaId: "manga-1", hour: 497001 },
        payload: { duration: 45 },
      },
    ]);
    expect(pull([], null, 100, "other").changes).toEqual([]);

    const conflict = pull(
      [
        readingTimeUpsert("older", 5, 999, 497000),
        readingTimeUpsert("equal", 10, 999, 497000),
        readingTimeUpsert("newer", 15, 300, 497000),
      ],
      first.nextCursor,
    );
    expect(conflict.results.map((result) => result.status)).toEqual([
      "ignored",
      "ignored",
      "applied",
    ]);
    expect(conflict.results[0]?.current).toMatchObject({
      type: "readingTime",
      action: "upsert",
      datetime: datetime(10),
      payload: { duration: 120 },
      revision: "1",
    });
    expect(conflict.changes).toMatchObject([
      {
        type: "readingTime",
        action: "upsert",
        revision: "3",
        datetime: datetime(15),
        key: { pluginId: "source-1", mangaId: "manga-1", hour: 497000 },
        payload: { duration: 300 },
      },
    ]);

    const deleted = pull(
      [
        readingTimeDelete("delete-tie", 15, 497000),
        readingTimeDelete("delete-dup", 15, 497000),
        readingTimeUpsert("upsert-tie", 15, 500, 497000),
      ],
      conflict.nextCursor,
    );
    expect(deleted.results.map((result) => result.status)).toEqual([
      "applied",
      "ignored",
      "ignored",
    ]);
    expect(deleted.results[2]?.current).toEqual({
      type: "readingTime",
      action: "delete",
      revision: "4",
      datetime: datetime(15),
      key: { pluginId: "source-1", mangaId: "manga-1", hour: 497000 },
    });
    expect(deleted.changes).toEqual([
      {
        type: "readingTime",
        action: "delete",
        revision: "4",
        datetime: datetime(15),
        key: { pluginId: "source-1", mangaId: "manga-1", hour: 497000 },
      },
    ]);

    const restored = pull(
      [readingTimeUpsert("restore", 16, 60, 497000)],
      deleted.nextCursor,
    );
    expect(restored.results[0]).toEqual({
      operationId: "restore",
      status: "applied",
      revision: "5",
    });
    expect(restored.changes).toMatchObject([
      {
        type: "readingTime",
        action: "upsert",
        revision: "5",
        datetime: datetime(16),
        payload: { duration: 60 },
      },
    ]);
  });

  test("readingTime delta add combines across devices, preserves max datetime, and respects tombstones", () => {
    const initial = pull([
      readingTimeAdd("device-a", 20, 100),
      readingTimeAdd("device-b-older", 10, 50),
      readingTimeAdd("device-c-equal", 20, 25),
      readingTimeAdd("device-d-newer", 30, 15),
    ]);
    expect(initial.results.map((result) => result.status)).toEqual([
      "applied",
      "applied",
      "applied",
      "applied",
    ]);
    expect(initial.changes).toEqual([
      {
        type: "readingTime",
        action: "upsert",
        revision: "4",
        datetime: datetime(30),
        key: { pluginId: "source-1", mangaId: "manga-1", hour: 497000 },
        payload: { duration: 190 },
      },
    ]);

    // An older delta in a subsequent sync still adds and keeps the newer datetime.
    const lateDelta = pull(
      [readingTimeAdd("offline-device", 5, 10)],
      initial.nextCursor,
    );
    expect(lateDelta.results[0]).toEqual({
      operationId: "offline-device",
      status: "applied",
      revision: "5",
    });
    expect(lateDelta.changes).toEqual([
      {
        type: "readingTime",
        action: "upsert",
        revision: "5",
        datetime: datetime(30),
        key: { pluginId: "source-1", mangaId: "manga-1", hour: 497000 },
        payload: { duration: 200 },
      },
    ]);

    // Upsert with older/equal datetime is ignored; newer upsert overwrites; add after upsert adds to it.
    const mixed = pull(
      [
        readingTimeUpsert("stale-upsert", 25, 1),
        readingTimeUpsert("newer-upsert", 40, 500),
        readingTimeAdd("delta-after-upsert", 35, 25),
      ],
      lateDelta.nextCursor,
    );
    expect(mixed.results.map((result) => result.status)).toEqual([
      "ignored",
      "applied",
      "applied",
    ]);
    expect(mixed.results[0]?.current).toMatchObject({
      action: "upsert",
      datetime: datetime(30),
      payload: { duration: 200 },
      revision: "5",
    });
    expect(mixed.changes).toMatchObject([
      {
        type: "readingTime",
        action: "upsert",
        revision: "7",
        datetime: datetime(40),
        payload: { duration: 525 },
      },
    ]);

    // Delete at equal datetime wins; older/equal deltas against tombstone are ignored; newer delta restores from 0.
    const tombstone = pull(
      [
        readingTimeDelete("del", 40),
        readingTimeAdd("stale-delta", 39, 10),
        readingTimeAdd("equal-delta", 40, 10),
        readingTimeAdd("restore-delta", 41, 33),
      ],
      mixed.nextCursor,
    );
    expect(tombstone.results.map((result) => result.status)).toEqual([
      "applied",
      "ignored",
      "ignored",
      "applied",
    ]);
    expect(tombstone.results[1]?.current).toEqual({
      type: "readingTime",
      action: "delete",
      revision: "8",
      datetime: datetime(40),
      key: { pluginId: "source-1", mangaId: "manga-1", hour: 497000 },
    });
    expect(tombstone.changes).toEqual([
      {
        type: "readingTime",
        action: "upsert",
        revision: "9",
        datetime: datetime(41),
        key: { pluginId: "source-1", mangaId: "manga-1", hour: 497000 },
        payload: { duration: 33 },
      },
    ]);

    // Safe integer saturation when adding near MAX_SAFE_INTEGER.
    const saturated = pull(
      [
        readingTimeUpsert("near-max", 50, Number.MAX_SAFE_INTEGER - 5),
        readingTimeAdd("overflow-add", 51, 100),
      ],
      tombstone.nextCursor,
    );
    expect(saturated.changes[0]).toMatchObject({
      action: "upsert",
      payload: { duration: Number.MAX_SAFE_INTEGER },
    });
  });

  test("readingTime validates key, payload, and action shapes", () => {
    const base = readingTimeUpsert("valid", 1, 60);
    const invalid = [
      { ...base, key: { ...base.key, hour: -1 } },
      { ...base, key: { ...base.key, hour: 1.5 } },
      { ...base, key: { ...base.key, hour: "497000" } },
      { ...base, key: { ...base.key, hour: Number.MAX_SAFE_INTEGER + 1 } },
      { ...base, key: { pluginId: "source-1", mangaId: "manga-1" } },
      { ...base, key: { ...base.key, extra: true } },
      { ...base, payload: { duration: -1 } },
      { ...base, payload: { duration: 12.5 } },
      { ...base, payload: { duration: "60" } },
      { ...base, payload: { duration: Number.MAX_SAFE_INTEGER + 1 } },
      { ...base, payload: {} },
      { ...base, payload: { duration: 60, extra: 1 } },
      { ...readingTimeAdd("bad-add", 1, -5) },
      { ...readingTimeDelete("bad-del", 1), payload: { duration: 10 } },
      { ...base, action: "clear" },
    ];
    expect(pull(invalid).results.map((result) => result.status)).toEqual(
      invalid.map(() => "invalid"),
    );
    expect(pull().changes).toEqual([]);

    const zero = pull([
      readingTimeUpsert("zero-upsert", 1, 0, 0),
      readingTimeAdd("zero-add", 2, 0, 0),
    ]);
    expect(zero.results.map((result) => result.status)).toEqual([
      "applied",
      "applied",
    ]);
    expect(zero.changes[0]).toMatchObject({
      key: { hour: 0 },
      payload: { duration: 0 },
    });
  });

  test("readingTime clear removes old entries, rejects late upserts/adds, preserves newer rows, and stays independent from progress clear", () => {
    pull([
      progress("progress", 5),
      readingTimeUpsert("old", 5, 120, 497000),
      readingTimeUpsert("future", 20, 60, 497001, "manga-2"),
    ]);

    const applied = pull([readingTimeClear("clear", 10)]);
    expect(applied.results[0]).toEqual({
      operationId: "clear",
      status: "applied",
      revision: "4",
    });
    expect(
      applied.changes.map((change) => [
        change.type,
        change.action,
        change.revision,
      ]),
    ).toEqual([
      ["progress", "upsert", "1"],
      ["readingTime", "upsert", "3"],
      ["readingTime", "clear", "4"],
    ]);

    const rejected = pull([
      readingTimeUpsert("late-upsert", 5, 30, 497002, "manga-3"),
      readingTimeUpsert("equal-upsert", 10, 30, 497000),
      readingTimeAdd("late-add", 5, 15, 497002, "manga-3"),
      readingTimeAdd("equal-add", 10, 15, 497000),
      readingTimeClear("stale-clear", 9),
      readingTimeClear("dup-clear", 10),
    ]);
    expect(rejected.results.map((result) => result.status)).toEqual([
      "ignored",
      "ignored",
      "ignored",
      "ignored",
      "ignored",
      "ignored",
    ]);
    expect(rejected.results[2]?.current).toEqual({
      type: "readingTime",
      action: "delete",
      key: { pluginId: "source-1", mangaId: "manga-3", hour: 497002 },
      datetime: datetime(10),
      revision: "4",
    });

    // Pre-clear adds against a preserved future row are ignored; post-clear adds accumulate.
    // Adding after clear on a cleared key restores from 0.
    const restored = pull([
      readingTimeAdd("pre-clear-add-future", 8, 40, 497001, "manga-2"),
      readingTimeAdd("at-clear-add-future", 10, 40, 497001, "manga-2"),
      readingTimeAdd("post-clear-add-future", 15, 40, 497001, "manga-2"),
      readingTimeAdd("restore-add", 11, 25, 497000),
    ]);
    expect(restored.results.map((result) => result.status)).toEqual([
      "ignored",
      "ignored",
      "applied",
      "applied",
    ]);
    expect(restored.results[0]?.current).toEqual({
      type: "readingTime",
      action: "upsert",
      revision: "3",
      datetime: datetime(20),
      key: { pluginId: "source-1", mangaId: "manga-2", hour: 497001 },
      payload: { duration: 60 },
    });
    expect(restored.changes).toContainEqual({
      type: "readingTime",
      action: "upsert",
      revision: "5",
      datetime: datetime(20),
      key: { pluginId: "source-1", mangaId: "manga-2", hour: 497001 },
      payload: { duration: 100 },
    });
    expect(restored.changes).toContainEqual({
      type: "readingTime",
      action: "upsert",
      revision: "6",
      datetime: datetime(11),
      key: { pluginId: "source-1", mangaId: "manga-1", hour: 497000 },
      payload: { duration: 25 },
    });

    // Clearing progress does not affect readingTime, and newer readingTime clear removes everything older.
    pull([clear("clear-progress", 30), readingTimeClear("new-clear", 30)]);
    expect(
      pull().changes.map((change) => [
        change.type,
        change.action,
        change.revision,
      ]),
    ).toEqual([
      ["progress", "clear", "7"],
      ["readingTime", "clear", "8"],
    ]);
  });

  test("newer wins, equal deletes win, tombstones survive and newer upserts restore", () => {
    expect(pull([progress("new", 10)]).results[0]?.status).toBe("applied");
    const ignored = pull([progress("old", 5), progress("equal", 10)]);
    expect(ignored.results.map((result) => result.status)).toEqual([
      "ignored",
      "ignored",
    ]);
    expect(ignored.results[0]?.current?.datetime).toBe(datetime(10));
    expect(ignored.results[0]?.current).not.toHaveProperty("operationId");
    const deletion: Mutation = {
      operationId: "delete",
      type: "progress",
      action: "delete",
      key: { pluginId: "source-1", mangaId: "manga-1" },
      datetime: datetime(10),
    };
    expect(pull([deletion]).changes[0]?.action).toBe("delete");
    expect(pull([deletion]).results[0]?.status).toBe("ignored");
    expect(pull([progress("same-time", 10)]).results[0]?.current?.action).toBe(
      "delete",
    );
    expect(pull([progress("restore", 11)]).changes[0]).toMatchObject({
      action: "upsert",
      datetime: datetime(11),
      revision: "3",
    });
  });

  test("duplicates are ignored without revisions and operation IDs never control merging", () => {
    const original = pull([progress("retry", 10), progress("retry", 10)]);
    expect(original.results.map((result) => result.status)).toEqual([
      "applied",
      "ignored",
    ]);
    expect(original.results.map((result) => result.revision)).toEqual([
      "1",
      "1",
    ]);
    expect(original.changes).toHaveLength(1);
    const retry = pull([progress("different-id", 10)], original.nextCursor);
    expect(retry.results[0]).toMatchObject({
      status: "ignored",
      revision: "1",
    });
    expect(retry.changes).toEqual([]);
    expect(retry.nextCursor).toBe(original.nextCursor);
    const newer = pull([progress("retry", 20)], original.nextCursor);
    expect(newer.results[0]).toEqual({
      operationId: "retry",
      status: "applied",
      revision: "2",
    });
    expect(pull([progress("retry", 10)]).results[0]?.current?.datetime).toBe(
      datetime(20),
    );
    expect(
      pull([{ ...progress("invalid", 30), payload: { page: -1 } }]).results[0]
        ?.status,
    ).toBe("invalid");
    expect(pull([progress("invalid", 30)]).results[0]).toMatchObject({
      status: "applied",
      revision: "3",
    });
    expect(
      pull([null, { type: "progress" }]).results.map(
        (result) => result.operationId,
      ),
    ).toEqual([null, null]);
  });

  test("clear removes old progress entries, rejects late uploads, and preserves newer progress", () => {
    pull([
      plugin("plugin", 1),
      progress("old", 5),
      progress("future", 20, "manga-2"),
    ]);
    const applied = pull([clear("clear", 10)]);
    expect(applied.results[0]?.status).toBe("applied");
    expect(
      applied.changes.map((change) => [
        change.type,
        change.action,
        change.revision,
      ]),
    ).toEqual([
      ["plugin", "upsert", "1"],
      ["progress", "upsert", "3"],
      ["progress", "clear", "4"],
    ]);
    const rejected = pull([
      progress("late-old", 5, "manga-3"),
      progress("equal", 10),
      clear("stale-clear", 9),
      clear("clear", 10),
    ]);
    expect(rejected.results.map((result) => result.status)).toEqual([
      "ignored",
      "ignored",
      "ignored",
      "ignored",
    ]);
    expect(rejected.results[0]?.current).toEqual({
      type: "progress",
      action: "delete",
      key: { pluginId: "source-1", mangaId: "manga-3" },
      datetime: datetime(10),
      revision: "4",
    });
    expect(pull([progress("restore", 11)]).results[0]).toMatchObject({
      status: "applied",
      revision: "5",
    });
    pull([clear("new-clear", 30)]);
    expect(pull([clear("clear", 10)]).results[0]).toEqual({
      operationId: "clear",
      status: "ignored",
      revision: "6",
    });
    expect(
      pull().changes.map((change) => [
        change.type,
        change.action,
        change.revision,
      ]),
    ).toEqual([
      ["plugin", "upsert", "1"],
      ["progress", "clear", "6"],
    ]);
  });

  test("clear applies to empty history; plugin deletion retains library items and progress", () => {
    expect(pull([clear("empty", 1)]).results[0]?.status).toBe("applied");
    pull([
      plugin("plugin", 2),
      progress("progress", 2),
      {
        operationId: "library",
        type: "savedManga",
        action: "upsert",
        datetime: datetime(2),
        key: { pluginId: "source-1", mangaId: "manga-1" },
        payload: {
          updates: true,
          updatesDatetime: datetime(2),
          latestChapter: { id: "chapter-2" },
        },
      },
    ]);
    const response = pull([
      {
        operationId: "remove-plugin",
        type: "plugin",
        action: "delete",
        key: { pluginId: "source-1" },
        datetime: datetime(3),
      },
    ]);
    expect(
      response.changes.map((change) => [
        change.type,
        change.action,
        change.revision,
      ]),
    ).toEqual([
      ["progress", "clear", "1"],
      ["progress", "upsert", "3"],
      ["savedManga", "upsert", "4"],
      ["plugin", "delete", "5"],
    ]);
  });

  test("live pages coalesce undelivered edits and revisit delivered rows after updates", () => {
    const page1 = pull(
      [
        progress("one", 1, "one"),
        progress("two", 2, "two"),
        progress("three", 3, "three"),
      ],
      null,
      1,
    );
    expect(page1.hasMore).toBe(true);
    pull([progress("two-new", 20, "two")]);
    const page2 = pull([], page1.nextCursor, 1);
    expect(page2.changes[0]).toMatchObject({
      key: { mangaId: "three" },
      revision: "3",
    });
    const page3 = pull([], page2.nextCursor, 1);
    expect(page3.changes[0]).toMatchObject({
      key: { mangaId: "two" },
      payload: { page: 20 },
      revision: "4",
    });
    expect(page3.hasMore).toBe(false);
    pull([progress("one-new", 30, "one")]);
    expect(pull([], page3.nextCursor).changes[0]).toMatchObject({
      key: { mangaId: "one" },
      revision: "5",
    });
    expect(pull().changes).toHaveLength(3);
  });

  test("a clear between pages removes obsolete rows and delivers the retained marker", () => {
    const page1 = pull(
      [
        progress("one", 1, "one"),
        progress("two", 2, "two"),
        progress("three", 3, "three"),
      ],
      null,
      1,
    );
    pull([progress("two-new", 20, "two"), clear("clear", 10)]);
    const page2 = pull([], page1.nextCursor, 1);
    expect(page2.changes[0]).toMatchObject({
      key: { mangaId: "two" },
      datetime: datetime(20),
      revision: "4",
    });
    const page3 = pull([], page2.nextCursor, 1);
    expect(page3.changes[0]).toEqual({
      type: "progress",
      action: "clear",
      datetime: datetime(10),
      revision: "5",
    });
    expect(page3.hasMore).toBe(false);
    expect(pull([], page3.nextCursor).changes).toEqual([]);
    expect(pull().changes).toHaveLength(2);
  });

  test("later writes join live pagination and upload results never skip pulled rows", () => {
    const initial = pull();
    const page1 = pull(
      [
        progress("one", 1, "one"),
        progress("two", 2, "two"),
        progress("three", 3, "three"),
      ],
      initial.nextCursor,
      1,
    );
    expect(page1.results.map((result) => result.revision)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(page1.changes[0]?.revision).toBe("1");
    pull([progress("four", 4, "four")]);
    const page2 = pull([], page1.nextCursor, 1);
    const page3 = pull([], page2.nextCursor, 1);
    expect(page2.changes[0]?.revision).toBe("2");
    expect(page3.changes[0]?.revision).toBe("3");
    expect(page3.hasMore).toBe(true);
    const page4 = pull([], page3.nextCursor, 1);
    expect(page4.changes[0]?.revision).toBe("4");
    expect(page4.hasMore).toBe(false);
    expect(pull([], page4.nextCursor).changes).toEqual([]);
  });

  test("bulk reads stay bounded for a 1000-mutation batch across all entity types", () => {
    const queries = spyOn(Database.prototype, "query");
    const readCount = () =>
      queries.mock.calls.filter(([query]) =>
        query.trimStart().toLowerCase().startsWith("select "),
      ).length;
    const mutations = Array.from({ length: 1000 }, (_, index): Mutation => {
      const key = { pluginId: `source-${index}`, mangaId: `manga-${index}` };

      if (index % 4 === 0)
        return {
          ...plugin(`plugin-${index}`, index),
          key: { pluginId: key.pluginId },
        };
      if (index % 4 === 1)
        return {
          operationId: `library-${index}`,
          type: "savedManga",
          action: "upsert",
          datetime: datetime(index),
          key,
          payload: {
            updates: true,
            updatesDatetime: datetime(index),
            latestChapter: { id: `chapter-${index}`, locked: false },
          },
        };
      if (index % 4 === 2)
        return {
          ...readingTimeUpsert(`reading-${index}`, index, index, index),
          key: { ...key, hour: index },
        };

      return { ...progress(`progress-${index}`, index), key };
    });

    try {
      expect(pull().changes).toEqual([]);
      expect(readCount()).toBe(1);
      queries.mockClear();

      const applied = pull(mutations);
      expect(
        applied.results.every((result) => result.status === "applied"),
      ).toBe(true);
      expect(applied.changes).toHaveLength(100);
      expect(applied.hasMore).toBe(true);
      expect(readCount()).toBe(2);
      queries.mockClear();

      const ignored = pull(mutations, applied.nextCursor);
      expect(
        ignored.results.every((result) => result.status === "ignored"),
      ).toBe(true);
      expect(ignored.results.map((result) => result.revision)).toEqual(
        applied.results.map((result) => result.revision),
      );
      expect(ignored.changes.map((change) => change.revision)).toEqual(
        Array.from({ length: 100 }, (_, index) => String(index + 101)),
      );
      expect(readCount()).toBe(2);
      queries.mockClear();

      pull([], ignored.nextCursor);
      expect(readCount()).toBe(2);
    } finally {
      queries.mockRestore();
    }
  });

  test("batched state tracks updates and clears in request order", () => {
    pull([progress("old", 5, "shared"), progress("future", 50, "future")]);

    const response = pull([
      progress("update", 20, "shared"),
      clear("first-clear", 25),
      progress("late", 22, "shared"),
      progress("restore", 26, "shared"),
      progress("duplicate", 26, "shared"),
      clear("second-clear", 30),
      progress("last-restore", 31, "shared"),
    ]);

    expect(response.results.map((result) => result.status)).toEqual([
      "applied",
      "applied",
      "ignored",
      "applied",
      "ignored",
      "applied",
      "applied",
    ]);
    expect(response.results[2]?.current).toMatchObject({
      action: "delete",
      datetime: datetime(25),
      revision: "4",
    });
    expect(response.results[4]?.current).toMatchObject({
      action: "upsert",
      datetime: datetime(26),
      payload: { page: 26 },
      revision: "5",
    });
    expect(response.changes).toEqual([
      {
        type: "progress",
        action: "upsert",
        revision: "2",
        datetime: datetime(50),
        key: { pluginId: "source-1", mangaId: "future" },
        payload: {
          chapterId: "chapter-1",
          chapterTitle: null,
          chapterIndex: 0,
          chapterCount: 0,
          page: 50,
          pageCount: 0,
          recordedDatetime: datetime(50),
        },
      },
      {
        type: "progress",
        action: "clear",
        revision: "6",
        datetime: datetime(30),
      },
      {
        type: "progress",
        action: "upsert",
        revision: "7",
        datetime: datetime(31),
        key: { pluginId: "source-1", mangaId: "shared" },
        payload: {
          chapterId: "chapter-1",
          chapterTitle: null,
          chapterIndex: 0,
          chapterCount: 0,
          page: 31,
          pageCount: 0,
          recordedDatetime: datetime(31),
        },
      },
    ]);
  });

  test("account isolation includes cursors; cursor rejection precedes writes", () => {
    const first = pull([progress("same-id", 10)]);
    expect(pull([], null, 100, "other").changes).toEqual([]);
    expect(
      pull([progress("same-id", 20)], null, 100, "other").results[0]?.status,
    ).toBe("applied");
    expect(() =>
      pull([progress("must-not-write", 30)], first.nextCursor, 100, "other"),
    ).toThrow(SyncError);
    expect(() =>
      pull([progress("must-not-write", 30)], first.nextCursor + "tamper"),
    ).toThrow(SyncError);
    expect(pull().changes[0]?.datetime).toBe(datetime(10));
    expect(pull([], null, 100, "other").changes[0]?.datetime).toBe(
      datetime(20),
    );
    expect(pull([progress("must-not-write", 30)]).results[0]?.status).toBe(
      "applied",
    );
  });

  test("invalid payloads, types, actions and datetimes never enter current state", () => {
    const response = pull([
      {
        ...progress("negative", 1),
        payload: { chapterId: "x", chapterTitle: null, page: -1 },
      },
      { ...progress("fractional-date", 1), datetime: datetime(1) + 0.5 },
      { ...progress("bad-type", 1), type: "unknown" },
      { ...clear("bad-clear", 1), key: { pluginId: "x", mangaId: "y" } },
      { ...plugin("bad-url", 1), payload: { url: "invalid" } },
      progress("valid", 2),
    ]);
    expect(response.results.map((result) => result.status)).toEqual([
      "invalid",
      "invalid",
      "invalid",
      "invalid",
      "invalid",
      "applied",
    ]);
    expect(response.changes).toHaveLength(1);
    expect(response.changes[0]).toMatchObject({
      datetime: datetime(2),
      revision: "1",
    });
  });

  test("datetime requires safe integer milliseconds and preserves numeric boundaries", () => {
    const invalid = [
      "2026-10-05T04:00:00.000Z",
      String(datetime(1)),
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
      NaN,
      Infinity,
      null,
    ];
    const rejected = pull(
      invalid.map((value) => ({
        ...progress("invalid-date", 0),
        datetime: value,
      })),
    );

    expect(rejected.results.map((result) => result.status)).toEqual(
      Array(invalid.length).fill("invalid"),
    );
    expect(rejected.changes).toEqual([]);

    const epoch = pull([{ ...progress("epoch", 0), datetime: 0 }]);
    expect(epoch.changes[0]?.datetime).toBe(0);
    const next = pull(
      [{ ...progress("one-millisecond", 1), datetime: 1 }],
      epoch.nextCursor,
    );
    expect(next.results[0]?.status).toBe("applied");
    expect(next.changes[0]?.datetime).toBe(1);

    const maximum = pull(
      [{ ...progress("maximum", 2), datetime: Number.MAX_SAFE_INTEGER }],
      next.nextCursor,
    );
    expect(maximum.changes[0]?.datetime).toBe(Number.MAX_SAFE_INTEGER);
    const ignored = pull(
      [{ ...progress("older", 1), datetime: Number.MAX_SAFE_INTEGER - 1 }],
      maximum.nextCursor,
    );
    expect(ignored.results[0]?.current?.datetime).toBe(Number.MAX_SAFE_INTEGER);
    expect(ignored.changes).toEqual([]);

    const cleared = pull([
      { ...clear("maximum-clear", 3), datetime: Number.MAX_SAFE_INTEGER },
    ]);
    expect(cleared.changes[0]).toMatchObject({
      action: "clear",
      datetime: Number.MAX_SAFE_INTEGER,
    });
    expect(
      pull([{ ...progress("late", 2), datetime: Number.MAX_SAFE_INTEGER }])
        .results[0]?.status,
    ).toBe("ignored");
  });

  test("oversized payload strings are rejected without writing or disrupting valid mutations", () => {
    const result = pull([
      {
        ...plugin("oversized-plugin", 1),
        payload: { ...plugin("", 1).payload, type: "x".repeat(65) },
      },
      {
        ...browsablePlugin("oversized-browsable", 1),
        payload: { ...browsablePlugin("", 1).payload, type: "x".repeat(65) },
      },
      {
        ...progress("oversized-title", 1),
        payload: {
          ...progress("", 1).payload,
          chapterTitle: "x".repeat(1025),
        },
      },
      {
        operationId: "oversized-latest-title",
        type: "savedManga",
        action: "upsert",
        datetime: datetime(1),
        key: { pluginId: "source-1", mangaId: "manga-1" },
        payload: {
          updates: true,
          updatesDatetime: datetime(1),
          latestChapter: { id: "chapter-1", title: "x".repeat(1025) },
        },
      },
      {
        ...progress("valid-title", 2),
        payload: {
          ...progress("", 2).payload,
          chapterTitle: "x".repeat(1024),
        },
      },
    ]);
    expect(result.results.map((entry) => entry.status)).toEqual([
      "invalid",
      "invalid",
      "invalid",
      "invalid",
      "applied",
    ]);
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({
      type: "progress",
      revision: "1",
      payload: { chapterTitle: "x".repeat(1024) },
    });
    expect(pull().changes).toEqual(result.changes);
  });

  test("latestChapter accepts optional fields, round-trips JSON, and rejects invalid shapes", () => {
    const libraryItem = (latestChapter: unknown, seconds = 1) => ({
      operationId: "library",
      type: "savedManga",
      action: "upsert",
      datetime: datetime(seconds),
      key: { pluginId: "source-1", mangaId: "manga-1" },
      payload: {
        updates: true,
        updatesDatetime: datetime(seconds),
        latestChapter,
      },
    });
    const invalid = pull(
      [
        "chapter-1",
        {},
        { id: 42 },
        { id: "chapter-1", title: null },
        { id: "chapter-1", locked: "false" },
      ].map((chapter) => libraryItem(chapter)),
    );
    expect(invalid.results.map((result) => result.status)).toEqual(
      Array(5).fill("invalid"),
    );
    expect(invalid.changes).toEqual([]);
    const chapter = { id: "chapter-1", title: 'Chapter "one"', locked: false };
    const full = pull([libraryItem(chapter)]);
    expect(full.results[0]?.status).toBe("applied");
    expect(full.changes[0]).toMatchObject({
      payload: { updates: true, latestChapter: chapter },
    });
    expect(
      pull([libraryItem({ id: "older" }, 0)]).results[0]?.current,
    ).toMatchObject({ payload: { latestChapter: chapter } });
    const minimal = pull(
      [libraryItem({ id: "chapter-2" }, 2)],
      full.nextCursor,
    );
    expect(minimal.changes[0]).toMatchObject({
      payload: { latestChapter: { id: "chapter-2" } },
    });
    const deletion = pull(
      [
        {
          operationId: "delete-library",
          type: "savedManga",
          action: "delete",
          datetime: datetime(2),
          key: { pluginId: "source-1", mangaId: "manga-1" },
        },
      ],
      minimal.nextCursor,
    );
    expect(deletion.changes[0]?.action).toBe("delete");
    expect(deletion.changes[0]).not.toHaveProperty("payload");
    const restored = pull(
      [libraryItem({ id: "chapter-3", locked: true }, 3)],
      deletion.nextCursor,
    );
    expect(restored.changes[0]).toMatchObject({
      payload: { latestChapter: { id: "chapter-3", locked: true } },
    });
  });

  test("a row write failure rolls back the entire batch and account revision", () => {
    const directory = mkdtempSync(join(tmpdir(), "mankai-sync-atomic-"));
    const filename = join(directory, "sync.sqlite");
    const diskStore = createStore(filename, secret);
    const connection = new Database(filename);
    try {
      connection.exec(`CREATE TRIGGER fail_progress BEFORE INSERT ON progress
        WHEN NEW.manga_id = 'fail' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() =>
        diskStore.sync(
          "reader",
          {
            cursor: null,
            mutations: [progress("first", 1), progress("fail", 2, "fail")],
          },
          100,
        ),
      ).toThrow();
      expect(
        diskStore.sync("reader", { cursor: null, mutations: [] }, 100).changes,
      ).toEqual([]);
      expect(
        connection.query("SELECT count(*) AS count FROM accounts").get(),
      ).toEqual({ count: 0 });
      connection.exec("DROP TRIGGER fail_progress");
      expect(
        diskStore.sync(
          "reader",
          { cursor: null, mutations: [progress("first", 1)] },
          100,
        ).results[0],
      ).toMatchObject({ status: "applied", revision: "1" });
    } finally {
      connection.close();
      diskStore.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("SQLite stores only current rows without receipts, changes, or operation IDs", () => {
    const directory = mkdtempSync(join(tmpdir(), "mankai-sync-state-"));
    const filename = join(directory, "sync.sqlite");
    let diskStore = createStore(filename, secret);
    const connection = new Database(filename);
    const libraryItem = (seconds: number): Mutation => ({
      operationId: "library",
      type: "savedManga",
      action: "upsert",
      datetime: datetime(seconds),
      key: { pluginId: "source-1", mangaId: "manga-1" },
      payload: {
        updates: seconds === 2,
        updatesDatetime: datetime(seconds),
        latestChapter: {
          id: `chapter-${seconds}`,
          title: `Chapter ${seconds}`,
          locked: false,
        },
      },
    });
    try {
      const response = diskStore.sync(
        "reader",
        {
          cursor: null,
          mutations: [
            plugin("plugin", 1),
            {
              ...plugin("plugin", 2),
              payload: { url: "https://example.com/latest", type: "js" },
            },
            libraryItem(1),
            libraryItem(2),
            progress("progress", 1),
            progress("progress", 2),
          ],
        },
        100,
      );
      expect(response.changes.map((change) => change.revision)).toEqual([
        "2",
        "4",
        "6",
      ]);
      for (const change of response.changes)
        expect(change).not.toHaveProperty("operationId");
      for (const table of ["accounts", "plugins", "saved_manga", "progress"]) {
        expect(
          connection.query(`SELECT count(*) AS count FROM ${table}`).get(),
        ).toEqual({ count: 1 });
        const columns = connection
          .query(`PRAGMA table_info(${table})`)
          .all() as { name: string; type: string }[];
        expect(
          columns.some((column) => column.name.includes("operation")),
        ).toBe(false);
        expect(
          columns.find((column) => column.name.endsWith("datetime"))?.type,
        ).toBe("INTEGER");

        if (table !== "accounts") {
          expect(
            connection
              .query(
                `SELECT datetime, typeof(datetime) AS storage_type FROM ${table}`,
              )
              .get(),
          ).toEqual({ datetime: datetime(2), storage_type: "integer" });
        }
      }
      expect(
        connection
          .query(
            "SELECT name FROM sqlite_master WHERE name IN ('receipts', 'changes')",
          )
          .all(),
      ).toEqual([]);
      expect(connection.query("SELECT url FROM plugins").get()).toEqual({
        url: "https://example.com/latest",
      });
      expect(
        connection
          .query(
            "SELECT updates, updates_datetime, latest_chapter FROM saved_manga",
          )
          .get(),
      ).toEqual({
        updates: 1,
        updates_datetime: datetime(2),
        latest_chapter: JSON.stringify({
          id: "chapter-2",
          title: "Chapter 2",
          locked: false,
        }),
      });
      diskStore.close();
      diskStore = createStore(filename, secret);
      const restoredLibrary = diskStore
        .sync("reader", { cursor: null, mutations: [] }, 100)
        .changes.find((change) => change.type === "savedManga");
      expect(restoredLibrary).toMatchObject({
        payload: {
          updates: true,
          updatesDatetime: datetime(2),
          latestChapter: { id: "chapter-2", title: "Chapter 2", locked: false },
        },
      });
      expect(
        connection.query("SELECT page, recorded_datetime FROM progress").get(),
      ).toEqual({
        page: 2,
        recorded_datetime: datetime(2),
      });
      const deletion: Mutation = {
        operationId: "progress",
        type: "progress",
        action: "delete",
        datetime: datetime(2),
        key: { pluginId: "source-1", mangaId: "manga-1" },
      };
      const deleted = diskStore.sync(
        "reader",
        { cursor: response.nextCursor, mutations: [deletion, deletion] },
        100,
      );
      expect(deleted.results.map((result) => result.status)).toEqual([
        "applied",
        "ignored",
      ]);
      expect(deleted.changes).toHaveLength(1);
      expect(
        connection
          .query(
            "SELECT deleted, chapter_id, chapter_title, chapter_index, chapter_count, page, page_count, recorded_datetime, revision FROM progress",
          )
          .get(),
      ).toEqual({
        deleted: 1,
        chapter_id: null,
        chapter_title: null,
        chapter_index: null,
        chapter_count: null,
        page: null,
        page_count: null,
        recorded_datetime: null,
        revision: 7,
      });
    } finally {
      connection.close();
      diskStore.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("current state and signed cursors persist; a retry after restart is ignored", () => {
    const directory = mkdtempSync(join(tmpdir(), "mankai-sync-test-"));
    let diskStore = createStore(join(directory, "sync.sqlite"), secret);
    try {
      const original = diskStore.sync(
        "reader",
        { cursor: null, mutations: [progress("persisted", 10)] },
        100,
      );
      diskStore.close();
      diskStore = createStore(join(directory, "sync.sqlite"), secret);
      const retry = diskStore.sync(
        "reader",
        { cursor: original.nextCursor, mutations: [progress("persisted", 10)] },
        100,
      );
      expect(retry.results[0]).toMatchObject({
        operationId: "persisted",
        status: "ignored",
        revision: "1",
        current: { datetime: datetime(10) },
      });
      expect(retry.changes).toEqual([]);
      expect(retry.nextCursor).toBe(original.nextCursor);
      expect(
        diskStore.sync("reader", { cursor: null, mutations: [] }, 100)
          .changes[0],
      ).toMatchObject({ datetime: datetime(10), revision: "1" });
      expect(
        diskStore.sync(
          "reader",
          {
            cursor: original.nextCursor,
            mutations: [progress("persisted", 11)],
          },
          100,
        ).results[0]?.revision,
      ).toBe("2");
    } finally {
      diskStore.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

test("upgrading removes existing manga snapshots and preserves account sync state", () => {
  const directory = mkdtempSync(join(tmpdir(), "mankai-sync-snapshots-"));
  const filename = join(directory, "sync.sqlite");
  const connection = new Database(filename);
  let store: ReturnType<typeof createStore> | undefined;
  try {
    const { name, folderMillis, sql } = readMigrationFiles({
      migrationsFolder,
    })[0]!;
    migrate(drizzle({ client: connection }), [
      {
        name,
        timestamp: folderMillis,
        sql: sql.join("--> statement-breakpoint"),
      },
    ]);
    connection.run("INSERT INTO accounts (account, revision) VALUES (?, ?)", [
      "reader",
      1,
    ]);
    connection.run("INSERT INTO manga_snapshots VALUES (?, ?, ?)", [
      "catalog",
      "manga-1",
      JSON.stringify({ id: "manga-1", title: "Existing snapshot" }),
    ]);

    store = createStore(filename, secret);
    expect(
      connection.query("SELECT COUNT(*) AS count FROM manga_snapshots").get(),
    ).toEqual({ count: 0 });
    expect(
      connection.query("SELECT account, revision FROM accounts").all(),
    ).toEqual([{ account: "reader", revision: 1 }]);
  } finally {
    store?.close();
    connection.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("HTTP authentication and request validation", () => {
  let app: ReturnType<typeof createApp>;
  let config: Config;
  beforeEach(async () => {
    config = await loadConfig("config.example.json");
    config.database = ":memory:";
    config.jwt.secret = secret;
    config.jwt.expiresInSeconds = 60;
    config.jwt.refreshExpiresInSeconds = 120;
    config.users.push({ username: "other-reader", password: "other-password" });
    app = createApp(config).listen({ hostname: "127.0.0.1", port: 0 });
  });
  afterEach(async () => {
    await app.stop();
  });
  const request = (
    method: "POST" | "PUT",
    endpoint: string,
    body: unknown,
    token?: string,
  ) =>
    fetch(new URL(endpoint, app.server!.url), {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  const post = (endpoint: string, body: unknown, token?: string) =>
    request("POST", endpoint, body, token);
  const login = async (username = "reader", password = "change-me") => {
    const response = await post("/auth/login", { username, password });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { refreshToken: string };
    expect(body).toEqual({ refreshToken: expect.any(String) });
    return body.refreshToken;
  };
  const refresh = async (refreshToken: string) => {
    const response = await post("/auth/refresh", { refreshToken });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { accessToken: string };
    expect(body).toEqual({ accessToken: expect.any(String) });
    return body.accessToken;
  };
  const authenticate = async () => refresh(await login());

  test("sync accepts both plugin kinds and returns their string payload types", async () => {
    const token = await authenticate();
    const mutations = [
      plugin("plugin", 1),
      browsablePlugin("browsable", 1),
      {
        ...plugin("missing-type", 2),
        payload: { url: "https://example.com/invalid" },
      },
    ];
    const uploaded = await post("/sync", { cursor: null, mutations }, token);
    expect(uploaded.status).toBe(200);
    const body = await uploaded.json();
    expect(
      body.results.map((result: { status: string }) => result.status),
    ).toEqual(["applied", "applied", "invalid"]);
    expect(body.changes).toMatchObject([
      { type: "plugin", payload: { type: "js" } },
      { type: "browsableplugin", payload: { type: "custom" } },
    ]);
    const pulled = await post("/sync", { cursor: null, mutations: [] }, token);
    expect(pulled.status).toBe(200);
    expect((await pulled.json()).changes).toEqual(body.changes);
    const removed = await post(
      "/sync",
      {
        cursor: body.nextCursor,
        mutations: [
          {
            operationId: "delete-browsable",
            type: "browsableplugin",
            action: "delete",
            datetime: datetime(2),
            key: { pluginId: "source-1" },
          },
        ],
      },
      token,
    );
    expect(removed.status).toBe(200);
    expect((await removed.json()).changes).toMatchObject([
      { type: "browsableplugin", action: "delete" },
    ]);
  });

  test("snapshot routes authenticate and handle mixed-plugin batches in request order", async () => {
    const token = await authenticate();
    const update = (body: unknown, accessToken?: string) =>
      request("PUT", "/snapshot", body, accessToken);
    const fetchSnapshots = (body: unknown, accessToken?: string) =>
      post("/snapshot", body, accessToken);
    const catalog = {
      pluginId: "catalog",
      manga: {
        id: "manga-1",
        title: "Title",
        cover: "/cover.jpg",
        status: 1,
        meta: "Metadata",
        latestChapter: {
          id: "chapter-1",
          locked: false,
          localizations: { ja: { title: "第一話" } },
        },
        localizations: {
          ja: { title: "題名", status: 2, latestChapter: { id: "chapter-2" } },
        },
      },
    };
    const other = {
      pluginId: "other",
      manga: { id: "manga-1", title: "Other" },
    };
    const extra = { pluginId: "other", manga: { id: "manga-2" } };
    const lookup = [
      { pluginId: "catalog", mangaId: "manga-2" },
      { pluginId: other.pluginId, mangaId: other.manga.id },
      { pluginId: catalog.pluginId, mangaId: catalog.manga.id },
    ];

    expect((await update([catalog, other])).status).toBe(401);
    expect((await fetchSnapshots(lookup)).status).toBe(401);
    expect(
      (
        await update(
          [catalog, { pluginId: "other", manga: { id: "invalid", status: 3 } }],
          token,
        )
      ).status,
    ).toBe(400);
    expect(await (await fetchSnapshots(lookup, token)).json()).toEqual([]);
    expect((await fetchSnapshots([{ mangaId: "manga-1" }], token)).status).toBe(
      400,
    );

    const uploaded = await update([catalog, other, extra], token);
    expect(uploaded.status).toBe(204);
    expect(await uploaded.text()).toBe("");
    const fetched = await fetchSnapshots(lookup, token);
    expect(fetched.status).toBe(200);
    expect(await fetched.json()).toEqual([other, catalog]);

    const replacement = {
      pluginId: catalog.pluginId,
      manga: { id: catalog.manga.id, title: "Updated" },
    };
    expect((await update([replacement], token)).status).toBe(204);
    expect(await (await fetchSnapshots(lookup, token)).json()).toEqual([
      other,
      replacement,
    ]);
    expect(
      await (
        await post("/sync", { cursor: null, mutations: [] }, token)
      ).json(),
    ).toMatchObject({ changes: [] });
  });

  test("snapshot reads and writes are isolated between accounts", async () => {
    const token = await authenticate();
    const otherToken = await refresh(
      await login("other-reader", "other-password"),
    );
    const key = { pluginId: "catalog", mangaId: "manga-1" };
    const snapshot = (title: string) => ({
      pluginId: key.pluginId,
      manga: { id: key.mangaId, title },
    });
    const first = snapshot("Reader's title");
    const second = snapshot("Other reader's title");

    expect((await request("PUT", "/snapshot", [first], token)).status).toBe(
      204,
    );
    const missing = await post("/snapshot", [key], otherToken);
    expect(missing.status).toBe(200);
    expect(await missing.json()).toEqual([]);

    expect(
      (await request("PUT", "/snapshot", [second], otherToken)).status,
    ).toBe(204);
    const own = await post("/snapshot", [key], token);
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual([first]);
    const other = await post("/snapshot", [key], otherToken);
    expect(other.status).toBe(200);
    expect(await other.json()).toEqual([second]);
  });

  test("login issues a refresh JWT and refresh issues an access JWT with configured lifetimes", async () => {
    const before = Math.floor(Date.now() / 1000);
    const refreshToken = await login();
    const accessToken = await refresh(refreshToken);
    const after = Math.floor(Date.now() / 1000);
    for (const [token, audience, lifetime] of [
      [refreshToken, "refresh", config.jwt.refreshExpiresInSeconds!],
      [accessToken, "access", config.jwt.expiresInSeconds],
    ] as const) {
      const claims = await app.decorator.jwt.verify(token);
      expect(claims).toMatchObject({
        iss: "mankai-sync",
        sub: "reader",
        aud: audience,
      });
      if (!claims) throw new Error("Invalid issued token");
      expect(claims.exp).toBeGreaterThanOrEqual(before + lifetime);
      expect(claims.exp).toBeLessThanOrEqual(after + lifetime);
    }
    expect(
      (await post("/sync", { cursor: null, mutations: [] }, accessToken))
        .status,
    ).toBe(200);
  });

  test("refresh lifetime defaults to 30 days when omitted from existing configs", async () => {
    await app.stop();
    delete config.jwt.refreshExpiresInSeconds;
    app = createApp(config).listen({ hostname: "127.0.0.1", port: 0 });
    const before = Math.floor(Date.now() / 1000);
    const token = await login();
    const claims = await app.decorator.jwt.verify(token);
    if (!claims) throw new Error("Invalid issued token");
    expect(claims.exp).toBeGreaterThanOrEqual(before + 2592000);
    expect(claims.exp).toBeLessThanOrEqual(
      Math.floor(Date.now() / 1000) + 2592000,
    );
    expect(await refresh(token)).toEqual(expect.any(String));
  });

  test("access and refresh tokens cannot be interchanged and the old auth route is removed", async () => {
    const refreshToken = await login();
    const accessToken = await refresh(refreshToken);
    expect(
      (await post("/sync", { cursor: null, mutations: [] }, refreshToken))
        .status,
    ).toBe(401);
    expect(
      (await post("/auth/refresh", { refreshToken: accessToken })).status,
    ).toBe(401);
    expect(
      (await post("/auth", { username: "reader", password: "change-me" }))
        .status,
    ).toBe(404);
  });

  test("returns 401 for wrong credentials and invalid, expired or incomplete JWTs", async () => {
    for (const username of ["reader", "unknown"]) {
      expect(
        (await post("/auth/login", { username, password: "wrong" })).status,
      ).toBe(401);
    }
    expect((await post("/sync", {})).status).toBe(401);

    for (const audience of ["access", "refresh"] as const) {
      const future = Math.floor(Date.now() / 1000) + 60;
      const valid = await app.decorator.jwt.sign({
        sub: "reader",
        aud: audience,
        exp: future,
      });
      const parts = valid.split(".");
      parts[2] = (parts[2]![0] === "A" ? "B" : "A") + parts[2]!.slice(1);
      const invalidTokens = [
        "",
        "invalid",
        parts.join("."),
        await app.decorator.jwt.sign({
          sub: "reader",
          aud: audience,
          exp: future - 120,
        }),
        await app.decorator.jwt.sign({ sub: "reader", aud: audience }),
        await app.decorator.jwt.sign({
          sub: "unknown",
          aud: audience,
          exp: future,
        }),
        await app.decorator.jwt.sign({ aud: audience, exp: future }),
        await app.decorator.jwt.sign({ sub: "reader", exp: future }),
        await app.decorator.jwt.sign({
          sub: "reader",
          aud: audience,
          exp: future,
          iss: "other-server",
        }),
        await app.decorator.jwt.sign({
          sub: "reader",
          aud: audience,
          exp: future,
          nbf: future,
        }),
      ];
      for (const token of invalidTokens) {
        const response =
          audience === "access"
            ? await post("/sync", { cursor: null, mutations: [] }, token)
            : await post("/auth/refresh", { refreshToken: token });
        expect(response.status).toBe(401);
      }
    }
  });

  test("a refresh token can renew access and retry the same sync mutations", async () => {
    const refreshToken = await login();
    const expired = await app.decorator.jwt.sign({
      sub: "reader",
      aud: "access",
      exp: Math.floor(Date.now() / 1000) - 1,
    });
    const body = {
      cursor: null,
      mutations: [progress("retry-after-refresh", 1)],
    };
    expect((await post("/sync", body, expired)).status).toBe(401);
    const first = await post("/sync", body, await refresh(refreshToken));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      results: [{ operationId: "retry-after-refresh", status: "applied" }],
    });
    const retry = await post("/sync", body, await refresh(refreshToken));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({
      results: [{ operationId: "retry-after-refresh", status: "ignored" }],
    });
  });

  test("validates login and refresh request bodies", async () => {
    for (const body of [
      null,
      [],
      {},
      { username: "reader" },
      { username: 123, password: "bad" },
      { username: "reader", password: null },
      { username: "x".repeat(129), password: "change-me" },
      { username: "reader", password: "x".repeat(1025) },
    ]) {
      expect((await post("/auth/login", body)).status).toBe(400);
    }
    for (const body of [
      null,
      [],
      {},
      { refreshToken: 123 },
      { refreshToken: null },
      { refreshToken: "x".repeat(4097) },
    ]) {
      expect((await post("/auth/refresh", body)).status).toBe(400);
    }
  });

  test("validates the request envelope and returns 400 for cursors without accepting mutations", async () => {
    const token = await authenticate();
    for (const body of [
      { cursor: null, mutations: [], limit: 0 },
      { cursor: null, mutations: [], limit: config.sync.pageSize + 1 },
      { cursor: null, mutations: [], limit: 1.5 },
      { mutations: [] },
      {
        cursor: null,
        mutations: Array(config.sync.maxMutations + 1).fill(null),
      },
    ]) {
      expect((await post("/sync", body, token)).status).toBe(400);
    }
    expect(
      (
        await post(
          "/sync",
          { cursor: "bad", mutations: [progress("rejected", 1)] },
          token,
        )
      ).status,
    ).toBe(400);
    const response = await post(
      "/sync",
      { cursor: null, mutations: [] },
      token,
    );
    expect(((await response.json()) as { changes: unknown[] }).changes).toEqual(
      [],
    );
    expect(
      (await post("/auth/login", { username: 123, password: "bad" })).status,
    ).toBe(400);
  });
});

describe("user configuration and startup", () => {
  const passwordHash =
    "$argon2id$v=19$m=65536,t=2,p=1$KLYNrdOxXwO4ic7lhOvcSuwJpHKpHG/+i1ugBWqteQg$zhtKbDinu8CxhXEXOx7aWbffJYK4ccOOJRk/BXpRCjg";

  test("users must supply exactly one password format", async () => {
    const directory = mkdtempSync(join(tmpdir(), "mankai-sync-config-"));
    const filename = join(directory, "config.json");
    const config = await loadConfig("config.example.json");
    try {
      for (const user of [
        { username: "reader" },
        { username: "reader", password: "change-me", passwordHash },
      ]) {
        await Bun.write(filename, JSON.stringify({ ...config, users: [user] }));
        await expect(loadConfig(filename)).rejects.toThrow("Invalid config");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("token lifetimes must be positive safe integers and refresh lifetime is optional", async () => {
    const directory = mkdtempSync(join(tmpdir(), "mankai-sync-config-"));
    const filename = join(directory, "config.json");
    const config = await loadConfig("config.example.json");
    try {
      delete config.jwt.refreshExpiresInSeconds;
      await Bun.write(filename, JSON.stringify(config));
      expect(
        (await loadConfig(filename)).jwt.refreshExpiresInSeconds,
      ).toBeUndefined();
      for (const key of ["expiresInSeconds", "refreshExpiresInSeconds"]) {
        for (const value of [
          0,
          -1,
          1.5,
          "60",
          null,
          true,
          Number.MAX_SAFE_INTEGER + 1,
        ]) {
          await Bun.write(
            filename,
            JSON.stringify({
              ...config,
              jwt: { ...config.jwt, [key]: value },
            }),
          );
          await expect(loadConfig(filename)).rejects.toThrow("Invalid config");
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("startup migrations precede plaintext and hashed authentication and run once across restarts", async () => {
    const directory = mkdtempSync(join(tmpdir(), "mankai-sync-startup-"));
    const filename = join(directory, "config.json");
    const config = await loadConfig("config.example.json");
    config.database = join(directory, "sync.sqlite");
    config.users.push({ username: "hashed-reader", passwordHash });
    let app: ReturnType<typeof createApp> | undefined;
    try {
      await Bun.write(filename, JSON.stringify(config));
      const loaded = await loadConfig(filename);
      app = createApp(loaded).listen({ hostname: "127.0.0.1", port: 0 });
      const authenticate = (username: string, password: string) =>
        fetch(new URL("/auth/login", app!.server!.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password }),
        });
      const migrationCount = () => {
        const connection = new Database(config.database, { readonly: true });
        try {
          return connection
            .query("SELECT count(*) AS count FROM __drizzle_migrations")
            .get();
        } finally {
          connection.close();
        }
      };
      const expectedCount = readMigrationFiles({ migrationsFolder }).length;
      expect(migrationCount()).toEqual({ count: expectedCount });
      for (const username of ["reader", "hashed-reader"]) {
        const login = await authenticate(username, "change-me");
        expect(login.status).toBe(200);
        const refreshToken = ((await login.json()) as { refreshToken: string })
          .refreshToken;
        const refreshed = await fetch(
          new URL("/auth/refresh", app.server!.url),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ refreshToken }),
          },
        );
        expect(refreshed.status).toBe(200);
        const accessToken = (
          (await refreshed.json()) as { accessToken: string }
        ).accessToken;
        expect(await app.decorator.jwt.verify(accessToken)).toMatchObject({
          sub: username,
          aud: "access",
        });
        expect((await authenticate(username, "wrong")).status).toBe(401);
      }
      await app.stop();
      app = createApp(loaded).listen({ hostname: "127.0.0.1", port: 0 });
      expect(migrationCount()).toEqual({ count: expectedCount });
      expect((await authenticate("reader", "change-me")).status).toBe(200);
    } finally {
      if (app) await app.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
