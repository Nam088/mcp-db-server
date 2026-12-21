import { describe, it, expect } from "vitest";
import { assertExplainDoesNotExecute, assertReadOnlyStatement, normalizeSql } from "../../src/tools/sql-guards.js";

const pgOk = (sql: string) => expect(() => assertReadOnlyStatement(sql, "postgres", "pg")).not.toThrow();
const pgBad = (sql: string) => expect(() => assertReadOnlyStatement(sql, "postgres", "pg")).toThrow(/READ_ONLY/);
const myOk = (sql: string) => expect(() => assertReadOnlyStatement(sql, "mysql", "my")).not.toThrow();
const myBad = (sql: string) => expect(() => assertReadOnlyStatement(sql, "mysql", "my")).toThrow(/READ_ONLY/);

describe("assertReadOnlyStatement (postgres)", () => {
  it.each([
    "SELECT * FROM users",
    "  with x as (select 1) select * from x",
    "(SELECT 1) UNION (SELECT 2)",
    "VALUES (1)",
    "TABLE users",
    "SHOW search_path",
    "EXPLAIN SELECT 1",
    "SELECT 'pg_terminate_backend(1)' AS just_a_string",
    "SELECT $$ dblink_exec $$",
    "SELECT 1 -- pg_terminate_backend(1)",
    "SELECT name AS \"dblinkish\" FROM t",
  ])("allows %s", pgOk);

  it.each([
    "SET default_transaction_read_only = off",
    "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
    "COPY (SELECT 1) TO '/tmp/x'",
    "DO $$ BEGIN PERFORM 1; END $$",
    "CALL p()",
    "PREPARE p AS SELECT 1",
    "INSERT INTO t VALUES (1)",
    "COMMIT",
    "/* hide */ DELETE FROM t",
    "SELECT pg_terminate_backend(123)",
    "select PG_CANCEL_BACKEND(1)",
    "SELECT pg_catalog.pg_terminate_backend(1)",
    'SELECT "pg_terminate_backend"(1)',
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT lo_export(1, '/tmp/x')",
    "SELECT dblink_exec('dbname=app', 'DELETE FROM t')",
    "SELECT * FROM dblink('dbname=app', 'select 1') AS t(a int)",
    "SELECT pg_advisory_lock(1)",
    "SELECT pg_reload_conf()",
    'SELECT U&"\\0070g_terminate_backend"(1)',
    "SELECT /* nested /* comment */ still comment */ pg_terminate_backend(1)",
  ])("refuses %s", pgBad);

  it("does not let a backslash hide a call inside an apparent string", () => {
    // With standard_conforming_strings=off, '\'' does not end the string.
    pgBad("SELECT '\\', pg_terminate_backend(1) --'");
  });
});

describe("assertReadOnlyStatement (mysql)", () => {
  it.each([
    "SELECT * FROM users",
    "SHOW TABLES",
    "DESCRIBE users",
    "desc users",
    "EXPLAIN SELECT 1",
    "SELECT 'load_file(x)'",
    "SELECT `kill` FROM t",
  ])("allows %s", myOk);

  it.each([
    "SET SESSION TRANSACTION READ WRITE",
    "KILL 42",
    "KILL QUERY 42",
    "INSERT INTO t VALUES (1)",
    "LOAD DATA INFILE '/x' INTO TABLE t",
    "SELECT * FROM t INTO OUTFILE '/tmp/x'",
    "SELECT 1 INTO DUMPFILE '/tmp/x'",
    "SELECT LOAD_FILE('/etc/passwd')",
    "SELECT GET_LOCK('x', 10)",
    "SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */",
    "/*!KILL 42*/",
    "# comment\nDELETE FROM t",
  ])("refuses %s", myBad);

  it("does not let NO_BACKSLASH_ESCAPES hide a call inside an apparent string", () => {
    myBad("SELECT '\\', load_file('/etc/passwd') -- '");
  });

  it("does not let ANSI_QUOTES hide a call inside an apparent string", () => {
    myBad('SELECT "x", get_lock("a", 1)');
  });
});

describe("assertExplainDoesNotExecute", () => {
  it.each([
    "SELECT 1",
    "(FORMAT JSON) SELECT 1",
    "(ANALYZE false) SELECT 1",
    "(ANALYZE off, COSTS on) SELECT 1",
    "VERBOSE SELECT 1",
    "SELECT analyze FROM t",
  ])("allows %s", (sql) => expect(() => assertExplainDoesNotExecute(sql)).not.toThrow());

  it.each([
    "ANALYZE DELETE FROM users",
    "analyse DELETE FROM users",
    "  /* x */ ANALYZE DELETE FROM users",
    "(ANALYZE) DELETE FROM users",
    "(ANALYZE true) DELETE FROM users",
    "(FORMAT JSON, ANALYZE) DELETE FROM users",
    "(ANALYZE 1, BUFFERS) DELETE FROM users",
    "VERBOSE ANALYZE DELETE FROM users",
  ])("refuses %s", (sql) => expect(() => assertExplainDoesNotExecute(sql)).toThrow(/EXPLAIN ANALYZE/));
});

describe("normalizeSql", () => {
  it("drops comments and literals, keeps quoted identifier names", () => {
    expect(normalizeSql(`SELECT "Name", 'x' -- c\nFROM t`, "postgres")).toMatch(/select name,\s+''\s+from t/);
  });
});
