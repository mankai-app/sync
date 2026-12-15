import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

import { mutationValidator, type Mutation } from "../src/protocol";

export type ServerCredentials = {
  url: string;
  username: string;
  password: string;
};

export type MigrationOptions = {
  log?: (message: string) => void;
};

export class HttpError extends Error {
  constructor(
    label: string,
    path: string,
    readonly status: number,
  ) {
    super(`${label}: ${path.split("?")[0]} returned HTTP ${status}`);
  }
}

export function object(
  value: unknown,
  description: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid ${description}: expected an object`);
  return value as Record<string, unknown>;
}

function token(value: unknown, label: string): string {
  if (typeof value !== "string" || !value)
    throw new Error(`${label}: authentication response is missing a token`);
  return value;
}

export function normalizeServerUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error(
      "Enter a complete server URL, such as https://sync.example.com",
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      "Server URLs must use HTTP(S), without credentials, a query, or a fragment",
    );
  return url.href.replace(/\/+$/, "");
}

export class Client {
  private accessToken = "";
  private refreshToken = "";
  private readonly base: string;

  constructor(
    private readonly credentials: ServerCredentials,
    private readonly label: string,
  ) {
    this.base = normalizeServerUrl(credentials.url);
  }

  private async json(
    method: string,
    path: string,
    body?: unknown,
    authenticated = false,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${this.base}/${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(authenticated
            ? { authorization: `Bearer ${this.accessToken}` }
            : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
      });
    } catch {
      throw new Error(
        `${this.label}: ${path.split("?")[0]} could not be reached (30-second timeout; redirects are not followed)`,
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      // Do not print response bodies: they can contain tokens or account data.
      throw new HttpError(this.label, path, response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new Error(
        `${this.label}: ${path.split("?")[0]} returned invalid JSON`,
      );
    }
  }

  async login() {
    const response = object(
      await this.json("POST", "auth/login", {
        username: this.credentials.username,
        password: this.credentials.password,
      }),
      `${this.label} login response`,
    );
    this.refreshToken = token(response.refreshToken, this.label);
    await this.refresh();
  }

  private async refresh() {
    const response = object(
      await this.json("POST", "auth/refresh", {
        refreshToken: this.refreshToken,
      }),
      `${this.label} refresh response`,
    );
    this.accessToken = token(response.accessToken, this.label);
  }

  async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    try {
      return await this.json(method, path, body, true);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
    }
    try {
      await this.refresh();
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
      await this.login();
    }
    // Retry with the same body, preserving operation IDs and datetimes.
    return this.json(method, path, body, true);
  }
}

export async function uploadMutations(
  destination: Client,
  mutations: Mutation[],
  summary: { applied: number; ignored: number },
  log: (message: string) => void,
): Promise<void> {
  let batchSize = 100;
  for (let offset = 0; offset < mutations.length;) {
    const batch = mutations.slice(offset, offset + batchSize);
    let response: Record<string, unknown>;
    try {
      response = object(
        await destination.request("POST", "sync", {
          cursor: null,
          limit: 1,
          mutations: batch,
        }),
        "destination server sync response",
      );
    } catch (error) {
      if (
        error instanceof HttpError &&
        [400, 413].includes(error.status) &&
        batch.length > 1
      ) {
        batchSize = Math.max(1, Math.floor(batch.length / 2));
        log(
          `Reducing upload batch size to ${batchSize} to fit the destination server's limits.`,
        );
        continue;
      }
      throw error;
    }
    if (
      !Array.isArray(response.results) ||
      response.results.length !== batch.length
    )
      throw new Error(
        "Destination server: sync response has an unexpected number of results",
      );
    for (const [index, value] of response.results.entries()) {
      const result = object(value, "destination server mutation result");
      if (result.operationId !== batch[index]!.operationId)
        throw new Error(
          "Destination server: mutation result operation ID does not match",
        );
      if (result.status === "applied") summary.applied++;
      else if (result.status === "ignored") summary.ignored++;
      else
        throw new Error(
          `Destination server rejected a mutation at export index ${offset + index}`,
        );
    }
    offset += batch.length;
    log(
      `Uploaded ${offset}/${mutations.length}: ${summary.applied} applied, ${summary.ignored} unchanged.`,
    );
  }
}

async function promptServers(): Promise<
  [ServerCredentials, ServerCredentials]
> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      "Run this command in an interactive terminal to enter credentials securely",
    );

  let hidden = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (!hidden) process.stdout.write(chunk, encoding);
      callback();
    },
  });
  const prompts = createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  const abort = new AbortController();
  prompts.on("SIGINT", () => abort.abort());
  prompts.on("close", () => abort.abort());
  const ask = async (label: string, secret = false): Promise<string> => {
    for (;;) {
      let answer: string;
      try {
        hidden = secret;
        if (secret) process.stdout.write(label);
        answer = await prompts.question(secret ? "" : label, {
          signal: abort.signal,
        });
      } catch {
        throw new Error("Migration cancelled");
      } finally {
        hidden = false;
        if (secret) process.stdout.write("\n");
      }
      if (secret ? answer.length > 0 : answer.trim().length > 0)
        return secret ? answer : answer.trim();
      console.log("A value is required.");
    }
  };
  const server = async (label: string): Promise<ServerCredentials> => {
    let url: string;
    for (;;) {
      try {
        url = normalizeServerUrl(await ask(`${label} server URL: `));
        break;
      } catch (error) {
        if (abort.signal.aborted) throw error;
        console.log(error instanceof Error ? error.message : "Invalid URL");
      }
    }
    return {
      url,
      username: await ask(`${label} username: `),
      password: await ask(`${label} password: `, true),
    };
  };

  try {
    return [await server("Source"), await server("Destination")];
  } finally {
    prompts.close();
    output.end();
  }
}

export type MigrationSummary = {
  downloaded: number;
  applied: number;
  ignored: number;
};

type ChangeMapper = (
  state: Record<string, unknown>,
  description: string,
) => Record<string, unknown>;

type Migrate = (
  sourceServer: ServerCredentials,
  destinationServer: ServerCredentials,
  options?: MigrationOptions,
) => Promise<MigrationSummary>;

export async function migrateAccount(
  sourceServer: ServerCredentials,
  destinationServer: ServerCredentials,
  options: MigrationOptions,
  mapChange: ChangeMapper = (state) => state,
): Promise<MigrationSummary> {
  if (
    normalizeServerUrl(sourceServer.url) ===
      normalizeServerUrl(destinationServer.url) &&
    sourceServer.username === destinationServer.username
  )
    throw new Error("The source and destination accounts must be different");

  const log = options.log ?? (() => {});
  const source = new Client(sourceServer, "Source server");
  const destination = new Client(destinationServer, "Destination server");
  log("Authenticating with both servers...");
  await source.login();
  await destination.login();
  await destination.request("POST", "sync", {
    cursor: null,
    limit: 1,
    mutations: [],
  });

  const mutations: Mutation[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let lastRevision = 0;
  for (;;) {
    // Let the source use its configured page size.
    const page = object(
      await source.request("POST", "sync", { cursor, mutations: [] }),
      "source sync response",
    );
    if (
      !Array.isArray(page.results) ||
      page.results.length !== 0 ||
      !Array.isArray(page.changes) ||
      typeof page.hasMore !== "boolean" ||
      typeof page.nextCursor !== "string" ||
      !page.nextCursor ||
      page.nextCursor.length > 2048
    )
      throw new Error("Source server returned an invalid sync response");
    if (
      page.hasMore &&
      (!page.changes.length || seenCursors.has(page.nextCursor))
    )
      throw new Error("Source server sync pagination did not advance");

    for (const value of page.changes) {
      const description = `Source change at index ${mutations.length}`;
      const { revision, ...state } = object(value, description);
      const revisionNumber = Number(revision);
      if (
        typeof revision !== "string" ||
        !/^[1-9]\d*$/.test(revision) ||
        !Number.isSafeInteger(revisionNumber) ||
        revisionNumber <= lastRevision
      )
        throw new Error(
          `${description}: revision must increase between changes`,
        );

      const mutation = {
        ...mapChange(state, description),
        operationId: crypto.randomUUID(),
      };
      if (!mutationValidator.Check(mutation)) {
        const path = mutationValidator.Errors(mutation).First()?.path;
        throw new Error(
          `${description}: invalid change${path ? ` (${path})` : ""}`,
        );
      }
      lastRevision = revisionNumber;
      mutations.push(mutation);
    }

    log(`Downloaded ${mutations.length} changes.`);
    if (!page.hasMore) break;
    cursor = page.nextCursor;
    seenCursors.add(cursor);
  }

  const summary = { downloaded: mutations.length, applied: 0, ignored: 0 };
  if (mutations.length)
    await uploadMutations(destination, mutations, summary, log);
  return summary;
}

export async function runMigration(
  filename: string,
  sourceVersion: "v2" | "v3",
  migrate: Migrate,
) {
  const usage = `Usage: bun run scripts/${filename}`;
  const args = Bun.argv.slice(2);
  try {
    if (args.length === 1 && ["-h", "--help"].includes(args[0]!)) {
      console.log(
        `${usage}\nCopies one Mankai Sync account from ${sourceVersion} to v3. Prompts for server URLs, usernames, and passwords.`,
      );
      return;
    }
    if (args.length) throw new Error(`Unknown arguments. ${usage}`);
    const [source, destination] = await promptServers();
    const summary = await migrate(source, destination, { log: console.log });
    console.log(
      `Migration complete. ${summary.applied} applied and ${summary.ignored} already current or superseded by destination changes.`,
    );
  } catch (error) {
    console.error(
      `Migration failed: ${error instanceof Error ? error.message : "Unknown error"}`,
    );
    process.exitCode = 1;
  }
}
