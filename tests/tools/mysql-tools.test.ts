import { describe, it, expect, vi } from "vitest";
import { registerMySqlTools } from "../../src/tools/mysql-tools.js";
import { withoutMultipleStatements } from "../../src/connections/mysql-connection.js";

class FakeServer {
  public tools: Record<string, { execute: (args: any) => Promise<string> }> = {};
  addTool(def: { name: string; execute: (args: any) => Promise<string> }): void {
    this.tools[def.name] = def;
  }
}

describe("mysql tools", () => {
  it("mysql_query runs query when connection is connected", async () => {
    const fakeServer = new FakeServer();
    const queryMock = vi.fn().mockResolvedValue([[{ id: 1, name: "test" }]]);
    const mockConn = {
      id: "mysql1",
      type: "mysql",
      readOnly: false,
      getClient: async () => ({ ok: true, client: { query: queryMock } }),
    };

    const fakeRegistry = {
      get: (id: string) => (id === "mysql1" ? mockConn : undefined),
      findOneByType: () => mockConn,
      countByType: () => 1,
    };

    registerMySqlTools(fakeServer as never, fakeRegistry as never);

    const res = await fakeServer.tools.mysql_query.execute({ sql: "SELECT * FROM users" });
    expect(JSON.parse(res)).toEqual([{ id: 1, name: "test" }]);
    expect(queryMock).toHaveBeenCalledWith("SELECT * FROM users");
  });

  it("mysql_execute_sql blocks when connection is readOnly", async () => {
    const fakeServer = new FakeServer();
    const mockConn = {
      id: "mysql1",
      type: "mysql",
      readOnly: true,
      getClient: async () => ({ ok: true, client: {} }),
    };

    const fakeRegistry = {
      get: (id: string) => mockConn,
      findOneByType: () => mockConn,
      countByType: () => 1,
    };

    registerMySqlTools(fakeServer as never, fakeRegistry as never);

    await expect(fakeServer.tools.mysql_execute_sql.execute({ sql: "DELETE FROM users" })).rejects.toThrow(
      "READ_ONLY mode",
    );
  });

  function readOnlySetup(failOn?: (sql: string) => boolean) {
    const executed: string[] = [];
    const pooled = {
      query: vi.fn(async (sql: string) => {
        executed.push(sql);
        if (failOn?.(sql)) throw new Error(`failed: ${sql}`);
        return [[{ ok: 1 }], []];
      }),
      release: vi.fn(),
      destroy: vi.fn(),
    };
    const pool = { getConnection: vi.fn(async () => pooled), query: vi.fn() };
    const mockConn = { id: "mysql1", type: "mysql", readOnly: true, getClient: async () => ({ ok: true, client: pool }) };
    const fakeServer = new FakeServer();
    registerMySqlTools(fakeServer as never, { get: () => mockConn, findOneByType: () => mockConn, countByType: () => 1 } as never);
    return { tools: fakeServer.tools, executed, pooled, pool };
  }

  it("mysql_query on a readOnly connection re-asserts read-only around the statement", async () => {
    const { tools, executed, pooled, pool } = readOnlySetup();
    await tools.mysql_query.execute({ sql: "SELECT 1" });
    expect(executed).toEqual([
      "SET SESSION TRANSACTION READ ONLY",
      "SELECT 1",
      "SET SESSION TRANSACTION READ ONLY",
    ]);
    expect(pool.query).not.toHaveBeenCalled();
    expect(pooled.release).toHaveBeenCalledTimes(1);
    expect(pooled.destroy).not.toHaveBeenCalled();
  });

  it("mysql_query on a readOnly connection refuses to run when read-only cannot be set", async () => {
    const { tools, executed, pooled } = readOnlySetup((sql) => sql.endsWith("READ ONLY"));
    await expect(tools.mysql_query.execute({ sql: "SELECT * FROM users" })).rejects.toThrow();
    expect(executed).not.toContain("SELECT * FROM users");
    expect(pooled.destroy).toHaveBeenCalledTimes(1);
    expect(pooled.release).not.toHaveBeenCalled();
  });

  it.each([
    "SET SESSION TRANSACTION READ WRITE",
    "KILL 42",
    "SELECT * FROM users INTO OUTFILE '/tmp/x'",
    "SELECT GET_LOCK('x', 60)",
  ])("mysql_query on a readOnly connection refuses %s without touching the database", async (sql) => {
    const { tools, pool } = readOnlySetup();
    await expect(tools.mysql_query.execute({ sql })).rejects.toThrow(/READ_ONLY/);
    expect(pool.getConnection).not.toHaveBeenCalled();
  });

  it("mysql_explain_query on a readOnly connection refuses EXPLAIN ANALYZE of a side-effect function", async () => {
    const { tools, pool } = readOnlySetup();
    await expect(tools.mysql_explain_query.execute({ sql: "ANALYZE SELECT GET_LOCK('x', 60)" })).rejects.toThrow(/READ_ONLY/);
    expect(pool.getConnection).not.toHaveBeenCalled();
  });

  it("mysql_explain_query on a readOnly connection runs inside the same guard", async () => {
    const { tools, executed } = readOnlySetup();
    await tools.mysql_explain_query.execute({ sql: "SELECT 1" });
    expect(executed).toEqual(["SET SESSION TRANSACTION READ ONLY", "EXPLAIN SELECT 1", "SET SESSION TRANSACTION READ ONLY"]);
  });

  it("withoutMultipleStatements strips the option from read-only connection strings", () => {
    const out = withoutMultipleStatements("mysql://u:p@h:3306/db?multipleStatements=true&charset=utf8mb4");
    expect(out).not.toMatch(/multiplestatements/i);
    expect(out).toContain("charset=utf8mb4");
    expect(withoutMultipleStatements("mysql://u:p@h/db?MultipleStatements=true")).not.toMatch(/multiplestatements/i);
  });
});
