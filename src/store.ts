import { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { and, defineRelations, eq, lte, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

import {
  accounts,
  plugins,
  browsableplugins,
  collections,
  mangaSnapshots,
  savedManga,
  progress,
  readingTime,
} from "./db/schema";
import {
  mutationValidator,
  SyncError,
  type Change,
  type MangaKey,
  type MangaSnapshotEntry,
  type Mutation,
  type Result,
  type SyncRequest,
  type Target,
} from "./protocol";

type Cursor = { account: string; after: number };

const targetKey = (target: Target) =>
  JSON.stringify([
    target.type,
    "id" in target.key ? target.key.id : target.key.pluginId,
    "mangaId" in target.key ? target.key.mangaId : null,
    "hour" in target.key ? target.key.hour : null,
  ]);

type Metadata = { revision: number; datetime: number };

const metadata = (row: Metadata) => ({
  revision: String(row.revision),
  datetime: row.datetime,
});

function pluginChange(row: typeof plugins.$inferSelect): Change {
  const base = {
    ...metadata(row),
    type: "plugin" as const,
    key: { pluginId: row.pluginId },
  };

  return row.deleted
    ? { ...base, action: "delete" }
    : {
        ...base,
        action: "upsert",
        payload: { url: row.url!, type: row.type! },
      };
}

function browsablePluginChange(
  row: typeof browsableplugins.$inferSelect,
): Change {
  const base = {
    ...metadata(row),
    type: "browsableplugin" as const,
    key: { pluginId: row.pluginId },
  };

  return row.deleted
    ? { ...base, action: "delete" }
    : {
        ...base,
        action: "upsert",
        payload: { data: row.data!, type: row.type! },
      };
}

function collectionChange(row: typeof collections.$inferSelect): Change {
  const base = {
    ...metadata(row),
    type: "collection" as const,
    key: { id: row.id },
  };

  return row.deleted
    ? { ...base, action: "delete" }
    : {
        ...base,
        action: "upsert",
        payload: {
          name: row.name,
          icon: row.icon,
          color: row.color,
          isPrivate: row.isPrivate,
          order: row.order ?? 0,
        },
      };
}

function savedMangaChange(row: typeof savedManga.$inferSelect): Change {
  const base = {
    ...metadata(row),
    type: "savedManga" as const,
    key: { pluginId: row.pluginId, mangaId: row.mangaId },
  };

  return row.deleted
    ? { ...base, action: "delete" }
    : {
        ...base,
        action: "upsert",
        payload: {
          updates: row.updates!,
          updatesDatetime: row.updatesDatetime ?? row.datetime,
          latestChapter: row.latestChapter!,
          collectionId: row.collectionId,
        },
      };
}

function progressChange(row: typeof progress.$inferSelect): Change {
  const base = {
    ...metadata(row),
    type: "progress" as const,
    key: { pluginId: row.pluginId, mangaId: row.mangaId },
  };

  return row.deleted
    ? { ...base, action: "delete" }
    : {
        ...base,
        action: "upsert",
        payload: {
          chapterId: row.chapterId!,
          chapterTitle: row.chapterTitle,
          chapterIndex: row.chapterIndex ?? 0,
          chapterCount: row.chapterCount ?? 0,
          page: row.page!,
          pageCount: row.pageCount ?? 0,
          recordedDatetime: row.recordedDatetime ?? row.datetime,
        },
      };
}

function readingTimeChange(row: typeof readingTime.$inferSelect): Change {
  const base = {
    ...metadata(row),
    type: "readingTime" as const,
    key: { pluginId: row.pluginId, mangaId: row.mangaId, hour: row.hour },
  };

  return row.deleted
    ? { ...base, action: "delete" }
    : {
        ...base,
        action: "upsert",
        payload: {
          duration: row.duration!,
        },
      };
}

function clearChange(
  state: typeof accounts.$inferSelect,
  type: "progress" | "readingTime",
): Change | undefined {
  const revision =
    type === "progress"
      ? state.progressClearRevision
      : state.readingTimeClearRevision;
  if (revision === null) return;

  const datetime =
    type === "progress"
      ? state.progressClearDatetime!
      : state.readingTimeClearDatetime!;

  return {
    revision: String(revision),
    datetime,
    type,
    action: "clear",
  };
}

export function createStore(filename: string, secret: string) {
  if (filename !== ":memory:")
    mkdirSync(dirname(filename), { recursive: true });

  const sqlite = new Database(filename, { create: true, strict: true });
  sqlite.run("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");

  const db = drizzle({
    client: sqlite,
    relations: defineRelations(
      {
        accounts,
        plugins,
        browsableplugins,
        collections,
        savedManga,
        progress,
        readingTime,
      },
      (r) => ({
        accounts: {
          plugins: r.many.plugins({
            from: r.accounts.account,
            to: r.plugins.account,
          }),
          browsableplugins: r.many.browsableplugins({
            from: r.accounts.account,
            to: r.browsableplugins.account,
          }),
          collections: r.many.collections({
            from: r.accounts.account,
            to: r.collections.account,
          }),
          savedManga: r.many.savedManga({
            from: r.accounts.account,
            to: r.savedManga.account,
          }),
          progress: r.many.progress({
            from: r.accounts.account,
            to: r.progress.account,
          }),
          readingTime: r.many.readingTime({
            from: r.accounts.account,
            to: r.readingTime.account,
          }),
        },
      }),
    ),
  });

  try {
    migrate(db, { migrationsFolder: resolve(import.meta.dir, "../drizzle") });
  } catch (error) {
    sqlite.close();

    throw error;
  }

  // Signing ties the cursor to its account and prevents clients from changing the revision.
  const signature = (value: string) =>
    createHmac("sha256", secret).update(`cursor:${value}`).digest();

  const encodeCursor = (account: string, after: number) => {
    const value = Buffer.from(
      JSON.stringify({ account, after } satisfies Cursor),
    ).toString("base64url");

    return `${value}.${signature(value).toString("base64url")}`;
  };

  const decodeCursor = (token: string, account: string): Cursor => {
    try {
      const parts = token.split(".");
      const [value, mac] = parts;

      if (parts.length !== 2 || !value || !mac) throw new Error();

      const expected = signature(value);
      const actual = Buffer.from(mac, "base64url");

      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        throw new Error();

      const cursor = JSON.parse(Buffer.from(value, "base64url").toString());

      if (
        !cursor ||
        cursor.account !== account ||
        !Number.isSafeInteger(cursor.after) ||
        cursor.after < 0
      )
        throw new Error();

      return cursor;
    } catch {
      throw new SyncError("Invalid cursor; bootstrap with cursor: null");
    }
  };

  function sync(account: string, request: SyncRequest, defaultLimit: number) {
    // The immediate transaction keeps concurrent syncs from racing between reads and writes.
    return db.transaction(
      (tx) => {
        const after =
          request.cursor === null
            ? 0
            : decodeCursor(request.cursor, account).after;

        // Clients send epoch milliseconds; validate the integer without altering it.
        const mutations = request.mutations.map(
          (input): Mutation | undefined => {
            if (
              !mutationValidator.Check(input) ||
              !Number.isSafeInteger(input.datetime)
            )
              return;

            if (
              input.type === "readingTime" &&
              input.action !== "clear" &&
              (!Number.isSafeInteger(input.key.hour) ||
                ((input.action === "upsert" || input.action === "add") &&
                  !Number.isSafeInteger(input.payload.duration)))
            )
              return;

            if (
              input.type === "progress" &&
              input.action === "upsert" &&
              (!Number.isSafeInteger(input.payload.chapterIndex) ||
                !Number.isSafeInteger(input.payload.chapterCount) ||
                !Number.isSafeInteger(input.payload.page) ||
                !Number.isSafeInteger(input.payload.pageCount) ||
                !Number.isSafeInteger(input.payload.recordedDatetime))
            )
              return;

            if (input.type === "savedManga" && input.action === "upsert") {
              if (!Number.isSafeInteger(input.payload.updatesDatetime)) return;

              return {
                ...input,
                payload: {
                  ...input.payload,
                  collectionId: input.payload.collectionId ?? null,
                },
              };
            }

            if (input.type === "collection" && input.action === "upsert") {
              if (!Number.isSafeInteger(input.payload.order)) return;

              return {
                ...input,
                payload: {
                  name: input.payload.name ?? null,
                  icon: input.payload.icon ?? null,
                  color: input.payload.color ?? null,
                  isPrivate: input.payload.isPrivate ?? null,
                  order: input.payload.order,
                },
              };
            }

            return input;
          },
        );

        const keys = {
          plugin: [] as string[],
          browsableplugin: [] as string[],
          collection: [] as string[],
          savedManga: [] as SQL[],
          progress: [] as SQL[],
          readingTime: [] as SQL[],
        };

        for (const mutation of mutations) {
          if (!mutation || mutation.action === "clear") continue;

          if (mutation.type === "collection")
            keys.collection.push(mutation.key.id);
          else if (
            mutation.type === "plugin" ||
            mutation.type === "browsableplugin"
          )
            keys[mutation.type].push(mutation.key.pluginId);
          else if (mutation.type === "readingTime")
            keys.readingTime.push(
              sql`(${mutation.key.pluginId}, ${mutation.key.mangaId}, ${mutation.key.hour})`,
            );
          else
            keys[mutation.type].push(
              sql`(${mutation.key.pluginId}, ${mutation.key.mangaId})`,
            );
        }

        // Match each plugin and manga ID as a pair.
        const matchKeys = (
          table: typeof savedManga | typeof progress,
          pairs: SQL[],
        ) =>
          pairs.length
            ? sql`(${table.pluginId}, ${table.mangaId}) in (${sql.join(pairs, sql`, `)})`
            : sql`false`;

        const matchReadingTimeKeys = (
          table: typeof readingTime,
          triples: SQL[],
        ) =>
          triples.length
            ? sql`(${table.pluginId}, ${table.mangaId}, ${table.hour}) in (${sql.join(triples, sql`, `)})`
            : sql`false`;

        // First read: account metadata and all mutation targets in one SQL statement.
        const loaded = tx.query.accounts
          .findFirst({
            where: { account },
            with: {
              plugins: { where: { pluginId: { in: keys.plugin } } },
              browsableplugins: {
                where: { pluginId: { in: keys.browsableplugin } },
              },
              collections: { where: { id: { in: keys.collection } } },
              savedManga: {
                where: { RAW: (table) => matchKeys(table, keys.savedManga) },
              },
              progress: {
                where: { RAW: (table) => matchKeys(table, keys.progress) },
              },
              readingTime: {
                where: {
                  RAW: (table) => matchReadingTimeKeys(table, keys.readingTime),
                },
              },
            },
          })
          .sync();

        const state: typeof accounts.$inferSelect = loaded ?? {
          account,
          revision: 0,
          progressClearDatetime: null,
          progressClearRevision: null,
          readingTimeClearDatetime: null,
          readingTimeClearRevision: null,
        };

        if (after > state.revision)
          throw new SyncError("Invalid cursor; bootstrap with cursor: null");

        // This map lives only for this sync and tracks earlier writes in the same batch.
        const currentRows = new Map<string, Change>();

        for (const change of [
          ...(loaded?.plugins ?? []).map(pluginChange),
          ...(loaded?.browsableplugins ?? []).map(browsablePluginChange),
          ...(loaded?.collections ?? []).map(collectionChange),
          ...(loaded?.savedManga ?? []).map(savedMangaChange),
          ...(loaded?.progress ?? []).map(progressChange),
          ...(loaded?.readingTime ?? []).map(readingTimeChange),
        ]) {
          if (change.action !== "clear")
            currentRows.set(targetKey(change), change);
        }

        const current = (target: Target): Change | undefined => {
          const row = currentRows.get(targetKey(target));

          if (target.type === "progress") {
            const clear = clearChange(state, "progress");

            // A clear also rejects late items whose keys were absent when it ran.
            if (clear && (!row || row.datetime <= clear.datetime)) {
              return {
                revision: clear.revision,
                datetime: clear.datetime,
                type: "progress",
                action: "delete",
                key: target.key,
              };
            }
          } else if (target.type === "readingTime") {
            const clear = clearChange(state, "readingTime");

            if (clear && (!row || row.datetime <= clear.datetime)) {
              return {
                revision: clear.revision,
                datetime: clear.datetime,
                type: "readingTime",
                action: "delete",
                key: target.key,
              };
            }
          }

          return row;
        };

        const nextRevision = () => {
          state.revision += 1;

          tx.insert(accounts)
            .values({ account, revision: state.revision })
            .onConflictDoUpdate({
              target: accounts.account,
              set: { revision: state.revision },
            })
            .run();

          return state.revision;
        };

        const results = request.mutations.map((input, index): Result => {
          const operationId =
            input &&
            typeof input === "object" &&
            "operationId" in input &&
            typeof input.operationId === "string" &&
            input.operationId.length > 0 &&
            input.operationId.length <= 128
              ? input.operationId
              : null;

          const mutation = mutations[index];

          if (!mutation) return { operationId, status: "invalid" };

          const target = mutation.action === "clear" ? undefined : mutation;

          const existing =
            mutation.action === "clear"
              ? clearChange(state, mutation.type)
              : current(mutation);
          const clearedAt =
            mutation.type === "readingTime"
              ? state.readingTimeClearDatetime
              : null;
          // Delta adds must be newer than any readingTime clear,
          // otherwise they always apply to live rows and must be newer than tombstones.
          // Normal mutations use datetime LWW; ties favor deletes. Identical retries remain ignored.
          const wins =
            mutation.action === "add"
              ? (clearedAt === null || mutation.datetime > clearedAt) &&
                (!existing ||
                  existing.action === "upsert" ||
                  mutation.datetime > existing.datetime)
              : !existing ||
                mutation.datetime > existing.datetime ||
                (mutation.datetime === existing.datetime &&
                  mutation.action === "delete" &&
                  existing.action === "upsert");

          if (!wins)
            return {
              operationId,
              status: "ignored",
              revision: existing!.revision,
              ...(target ? { current: existing } : {}),
            };

          const revision = nextRevision();

          if (mutation.action === "clear") {
            if (mutation.type === "progress") {
              state.progressClearDatetime = mutation.datetime;
              state.progressClearRevision = revision;

              tx.update(accounts)
                .set({
                  progressClearDatetime: state.progressClearDatetime,
                  progressClearRevision: state.progressClearRevision,
                })
                .where(eq(accounts.account, account))
                .run();

              // The retained clear marker covers these keys, so old progress rows can be removed.
              tx.delete(progress)
                .where(
                  and(
                    eq(progress.account, account),
                    lte(progress.datetime, mutation.datetime),
                  ),
                )
                .run();
            } else {
              state.readingTimeClearDatetime = mutation.datetime;
              state.readingTimeClearRevision = revision;

              tx.update(accounts)
                .set({
                  readingTimeClearDatetime: state.readingTimeClearDatetime,
                  readingTimeClearRevision: state.readingTimeClearRevision,
                })
                .where(eq(accounts.account, account))
                .run();

              // The retained clear marker covers these keys, so old readingTime rows can be removed.
              tx.delete(readingTime)
                .where(
                  and(
                    eq(readingTime.account, account),
                    lte(readingTime.datetime, mutation.datetime),
                  ),
                )
                .run();
            }
          } else {
            const base = {
              account,
              revision,
              datetime: mutation.datetime,
              deleted: mutation.action === "delete",
            };

            if (mutation.type === "plugin") {
              const row = {
                ...base,
                pluginId: mutation.key.pluginId,
                ...(mutation.action === "upsert"
                  ? mutation.payload
                  : { url: null, type: null }),
              };

              tx.insert(plugins)
                .values(row)
                .onConflictDoUpdate({
                  target: [plugins.account, plugins.pluginId],
                  set: row,
                })
                .run();
            } else if (mutation.type === "browsableplugin") {
              const row = {
                ...base,
                pluginId: mutation.key.pluginId,
                ...(mutation.action === "upsert"
                  ? mutation.payload
                  : { data: null, type: null }),
              };

              tx.insert(browsableplugins)
                .values(row)
                .onConflictDoUpdate({
                  target: [browsableplugins.account, browsableplugins.pluginId],
                  set: row,
                })
                .run();
            } else if (mutation.type === "collection") {
              const row = {
                ...base,
                // Collections span plugins. The shared item columns require a value.
                pluginId: "",
                id: mutation.key.id,
                ...(mutation.action === "upsert"
                  ? mutation.payload
                  : {
                      name: null,
                      icon: null,
                      color: null,
                      isPrivate: null,
                      order: null,
                    }),
              };

              tx.insert(collections)
                .values(row)
                .onConflictDoUpdate({
                  target: [collections.account, collections.id],
                  set: row,
                })
                .run();
            } else if (mutation.type === "savedManga") {
              const row = {
                ...base,
                ...mutation.key,
                ...(mutation.action === "upsert"
                  ? mutation.payload
                  : {
                      updates: null,
                      updatesDatetime: null,
                      latestChapter: null,
                      collectionId: null,
                    }),
              };

              tx.insert(savedManga)
                .values(row)
                .onConflictDoUpdate({
                  target: [
                    savedManga.account,
                    savedManga.pluginId,
                    savedManga.mangaId,
                  ],
                  set: row,
                })
                .run();
            } else if (mutation.type === "readingTime") {
              const effectiveDatetime =
                mutation.action === "add" &&
                existing?.type === "readingTime" &&
                existing.action === "upsert"
                  ? Math.max(existing.datetime, mutation.datetime)
                  : mutation.datetime;
              const duration =
                mutation.action === "delete"
                  ? null
                  : mutation.action === "add" &&
                      existing?.type === "readingTime" &&
                      existing.action === "upsert"
                    ? Math.min(
                        Number.MAX_SAFE_INTEGER,
                        existing.payload.duration + mutation.payload.duration,
                      )
                    : mutation.payload.duration;

              const row = {
                ...base,
                datetime: effectiveDatetime,
                ...mutation.key,
                duration,
              };

              tx.insert(readingTime)
                .values(row)
                .onConflictDoUpdate({
                  target: [
                    readingTime.account,
                    readingTime.pluginId,
                    readingTime.mangaId,
                    readingTime.hour,
                  ],
                  set: row,
                })
                .run();

              currentRows.set(
                targetKey(mutation),
                mutation.action === "delete"
                  ? {
                      revision: String(revision),
                      datetime: effectiveDatetime,
                      type: "readingTime",
                      action: "delete",
                      key: mutation.key,
                    }
                  : {
                      revision: String(revision),
                      datetime: effectiveDatetime,
                      type: "readingTime",
                      action: "upsert",
                      key: mutation.key,
                      payload: { duration: duration! },
                    },
              );
            } else {
              const row = {
                ...base,
                ...mutation.key,
                ...(mutation.action === "upsert"
                  ? mutation.payload
                  : {
                      chapterId: null,
                      chapterTitle: null,
                      chapterIndex: null,
                      chapterCount: null,
                      page: null,
                      pageCount: null,
                      recordedDatetime: null,
                    }),
              };

              tx.insert(progress)
                .values(row)
                .onConflictDoUpdate({
                  target: [
                    progress.account,
                    progress.pluginId,
                    progress.mangaId,
                  ],
                  set: row,
                })
                .run();
            }

            if (mutation.type !== "readingTime") {
              const { operationId: _operationId, ...change } = mutation;
              currentRows.set(targetKey(mutation), {
                ...change,
                revision: String(revision),
              });
            }
          }

          return { operationId, status: "applied", revision: String(revision) };
        });

        const limit = request.limit ?? defaultLimit;

        // Second read: fetch current rows after uploads have been merged.
        // limit+1 per table is enough to find the next global page and detect hasMore.
        const pageState =
          state.revision === 0
            ? undefined
            : tx.query.accounts
                .findFirst({
                  columns: { account: true },
                  where: { account },
                  with: {
                    plugins: {
                      where: { revision: { gt: after } },
                      orderBy: { revision: "asc" },
                      limit: limit + 1,
                    },
                    browsableplugins: {
                      where: { revision: { gt: after } },
                      orderBy: { revision: "asc" },
                      limit: limit + 1,
                    },
                    collections: {
                      where: { revision: { gt: after } },
                      orderBy: { revision: "asc" },
                      limit: limit + 1,
                    },
                    savedManga: {
                      where: { revision: { gt: after } },
                      orderBy: { revision: "asc" },
                      limit: limit + 1,
                    },
                    progress: {
                      where: { revision: { gt: after } },
                      orderBy: { revision: "asc" },
                      limit: limit + 1,
                    },
                    readingTime: {
                      where: { revision: { gt: after } },
                      orderBy: { revision: "asc" },
                      limit: limit + 1,
                    },
                  },
                })
                .sync();

        const pending = [
          ...(pageState?.plugins ?? []).map(pluginChange),
          ...(pageState?.browsableplugins ?? []).map(browsablePluginChange),
          ...(pageState?.collections ?? []).map(collectionChange),
          ...(pageState?.savedManga ?? []).map(savedMangaChange),
          ...(pageState?.progress ?? []).map(progressChange),
          ...(pageState?.readingTime ?? []).map(readingTimeChange),
        ];

        for (const type of ["progress", "readingTime"] as const) {
          const clear = clearChange(state, type);
          if (clear && Number(clear.revision) > after) pending.push(clear);
        }

        pending.sort((a, b) => Number(a.revision) - Number(b.revision));
        const page = pending.slice(0, limit);

        return {
          results,
          changes: page,
          // Upload results never advance the cursor past rows that have not been delivered.
          nextCursor: encodeCursor(
            account,
            page.length
              ? Number(page[page.length - 1]!.revision)
              : state.revision,
          ),
          hasMore: pending.length > limit,
        };
      },
      { behavior: "immediate" },
    );
  }

  function updateMangaSnapshots(
    account: string,
    snapshots: MangaSnapshotEntry[],
  ) {
    if (!snapshots.length) return;

    db.insert(mangaSnapshots)
      .values(
        snapshots.map(({ pluginId, manga }) => ({
          account,
          pluginId,
          mangaId: manga.id,
          data: manga,
        })),
      )
      .onConflictDoUpdate({
        target: [
          mangaSnapshots.account,
          mangaSnapshots.pluginId,
          mangaSnapshots.mangaId,
        ],
        set: { data: sql`excluded.data` },
      })
      .run();
  }

  function fetchMangaSnapshots(
    account: string,
    keys: MangaKey[],
  ): MangaSnapshotEntry[] {
    if (!keys.length) return [];

    const pairs = keys.map(
      ({ pluginId, mangaId }) => sql`(${pluginId}, ${mangaId})`,
    );
    const rows = db
      .select({
        pluginId: mangaSnapshots.pluginId,
        mangaId: mangaSnapshots.mangaId,
        manga: mangaSnapshots.data,
      })
      .from(mangaSnapshots)
      .where(
        and(
          eq(mangaSnapshots.account, account),
          sql`(${mangaSnapshots.pluginId}, ${mangaSnapshots.mangaId}) in (values ${sql.join(pairs, sql`, `)})`,
        ),
      )
      .all();

    const keyFor = ({ pluginId, mangaId }: MangaKey) =>
      JSON.stringify([pluginId, mangaId]);
    const snapshots = new Map(
      rows.map(({ pluginId, mangaId, manga }) => [
        keyFor({ pluginId, mangaId }),
        { pluginId, manga },
      ]),
    );

    return keys.flatMap((key) => snapshots.get(keyFor(key)) ?? []);
  }

  return {
    sync,
    updateMangaSnapshots,
    fetchMangaSnapshots,
    close: () => sqlite.close(),
  };
}
