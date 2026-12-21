import { describe, it, expect, vi, beforeEach } from "vitest";

const pingMock = vi.fn();
const queryMock = vi.fn();
const releaseMock = vi.fn();
const poolOnMock = vi.fn();
const createPoolMock = vi.fn();
const getConnectionMock = vi.fn().mockImplementation(() => ({
  ping: pingMock,
  query: queryMock,
  release: releaseMock,
}));

vi.mock("mysql2/promise", () => {
  return {
    default: {
      createPool: createPoolMock.mockImplementation(() => ({
        on: poolOnMock,
        getConnection: getConnectionMock,
        end: vi.fn().mockResolvedValue(undefined),
      })),
    },
  };
});

const { MySqlConnection } = await import("../../src/connections/mysql-connection.js");

const fastSleep = (_ms: number) => new Promise<void>((resolve) => setTimeout(resolve, 1));

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe("MySqlConnection", () => {
  beforeEach(() => {
    pingMock.mockReset();
    queryMock.mockReset();
    releaseMock.mockReset();
    getConnectionMock.mockClear();
    poolOnMock.mockClear();
    createPoolMock.mockClear();
  });

  it("read-only: sets READ ONLY on every new pooled connection and strips multipleStatements", async () => {
    pingMock.mockResolvedValue(undefined);
    queryMock.mockResolvedValue([]);

    const conn = new MySqlConnection({
      id: "ro",
      connectionString: "mysql://localhost:3306/db?multipleStatements=true",
      readOnly: true,
      sleep: fastSleep,
    });
    conn.start();
    await waitUntil(() => conn.state === "connected");

    expect(createPoolMock.mock.calls[0][0]).not.toMatch(/multipleStatements/i);
    const hook = poolOnMock.mock.calls.find(([event]) => event === "connection")?.[1];
    expect(hook).toBeTypeOf("function");
    const coreQuery = vi.fn();
    hook({ query: coreQuery });
    expect(coreQuery.mock.calls[0][0]).toBe("SET SESSION TRANSACTION READ ONLY");
    expect(queryMock).toHaveBeenCalledWith("SET SESSION TRANSACTION READ ONLY");
    await conn.stop();
  });

  it("read-only: fails to connect when the server refuses a read-only session", async () => {
    pingMock.mockResolvedValue(undefined);
    queryMock.mockRejectedValue(new Error("unsupported"));

    const conn = new MySqlConnection({
      id: "ro2",
      connectionString: "mysql://localhost:3306/db",
      readOnly: true,
      maxRetries: 0,
      sleep: fastSleep,
    });
    conn.start();
    await waitUntil(() => conn.state === "failed");
    expect(conn.state).toBe("failed");
    await conn.stop();
  });

  it("connects successfully when ping resolves", async () => {
    pingMock.mockResolvedValue(undefined);
    queryMock.mockResolvedValue([]);

    const conn = new MySqlConnection({ id: "my1", connectionString: "mysql://localhost:3306/db", sleep: fastSleep });
    conn.start();

    await waitUntil(() => conn.state === "connected");
    expect((await conn.getClient()).ok).toBe(true);
    await conn.stop();
  });

  it("reports failed state when ping fails", async () => {
    pingMock.mockRejectedValue(new Error("access denied"));

    const conn = new MySqlConnection({
      id: "my2",
      connectionString: "mysql://localhost:3306/db",
      baseBackoffMs: 1,
      maxBackoffMs: 1,
      sleep: fastSleep,
    });
    conn.start();

    await waitUntil(() => conn.state === "failed" || conn.state === "retrying");
    const result = await conn.getClient();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status.lastError?.message).toBe("access denied");
    await conn.stop();
  });

  it("carries its readOnly status", () => {
    const connReadOnly = new MySqlConnection({ id: "my3", connectionString: "mysql://x", readOnly: true });
    expect(connReadOnly.readOnly).toBe(true);

    const connWritable = new MySqlConnection({ id: "my4", connectionString: "mysql://x", readOnly: false });
    expect(connWritable.readOnly).toBe(false);
  });
});
