import type { Pool } from "mysql2/promise";
import { BaseConnection, type BaseConnectionOptions } from "./base-connection.js";

export interface MySqlConnectionOptions extends Omit<BaseConnectionOptions, "type"> {
  connectionString: string;
  statementTimeoutMs?: number;
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;

export class MySqlConnection extends BaseConnection<Pool> {
  private readonly connectionString: string;
  public readonly statementTimeoutMs: number;

  constructor(options: MySqlConnectionOptions) {
    super({ ...options, type: "mysql" });
    this.connectionString = options.connectionString;
    this.statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  }

  protected async attemptConnect(): Promise<Pool> {
    let mysqlModule;
    try {
      mysqlModule = await import("mysql2/promise");
    } catch {
      throw new Error("MySQL driver 'mysql2' is not installed. Please run 'npm install mysql2'.");
    }
    const mysql = mysqlModule.default ?? mysqlModule;

    const pool = mysql.createPool(
      this.readOnly ? withoutMultipleStatements(this.connectionString) : this.connectionString,
    );
    if (this.readOnly) {
      // SET SESSION only affects the one physical connection it runs on, so apply it to
      // every connection the pool opens, not just the first. The command is queued on the
      // new connection before the pool hands it to its first caller.
      pool.on("connection", (core) => {
        (core as unknown as { query(sql: string, cb: (err: Error | null) => void): void }).query(
          "SET SESSION TRANSACTION READ ONLY",
          () => {
            // Failures are handled where it matters: the free-form read tools re-assert
            // the mode on their own checked-out connection and refuse to run without it.
          },
        );
      });
    }
    const conn = await pool.getConnection();
    try {
      await conn.ping();
      if (this.readOnly) {
        // Fail closed: a read-only connection whose server rejects read-only sessions
        // must not come up as if it were protected.
        await conn.query("SET SESSION TRANSACTION READ ONLY");
      }
    } finally {
      conn.release();
    }
    return pool;
  }

  protected async pingClient(pool: Pool): Promise<void> {
    const conn = await pool.getConnection();
    try {
      await conn.ping();
    } finally {
      conn.release();
    }
  }

  protected async closeClient(pool: Pool): Promise<void> {
    await pool.end();
  }
}

/**
 * Removes multipleStatements from a read-only connection string. With it on, one
 * read-tool call such as "SET SESSION TRANSACTION READ WRITE; COMMIT; DELETE ..."
 * could switch the session back to read-write and write in the same round trip.
 * (mysql2 lets the URI value win over an explicit `multipleStatements: false` option,
 * so the parameter has to be removed from the URI itself.)
 */
export function withoutMultipleStatements(connectionString: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return connectionString;
  }
  for (const key of [...url.searchParams.keys()]) {
    if (key.toLowerCase() === "multiplestatements") url.searchParams.delete(key);
  }
  return url.toString();
}
