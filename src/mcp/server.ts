import { FastMCP } from "fastmcp";
import type { ConnectionRegistry } from "../connections/registry.js";
import { registerStatusTools } from "../tools/status-tools.js";
import { registerPostgresTools } from "../tools/postgres-tools.js";
import { registerRedisTools } from "../tools/redis-tools.js";
import { registerElasticsearchTools } from "../tools/elasticsearch-tools.js";
import { registerMySqlTools } from "../tools/mysql-tools.js";
import { registerMongoDbTools } from "../tools/mongodb-tools.js";
import { registerLdapTools } from "../tools/ldap-tools.js";

/**
 * Tools that can change data or server state on a connection that is not read-only.
 * Every other tool is annotated readOnlyHint: true so MCP hosts can tell them apart.
 *
 * The free-form tools (pg_query, mysql_query, mongo_aggregate) are listed here because
 * on a writable connection they can write (a data-modifying CTE, $out/$merge, ...);
 * on a read-only connection the server refuses that. tests/mcp/server.test.ts checks
 * that every tool calling requireWritable is in this set.
 */
export const TOOLS_THAT_MAY_WRITE: ReadonlySet<string> = new Set([
  // Postgres
  "pg_query",
  "pg_execute_sql",
  "pg_kill_query",
  "pg_vacuum_analyze",
  "pg_refresh_materialized_view",
  // MySQL
  "mysql_query",
  "mysql_execute_sql",
  "mysql_kill_query",
  "mysql_analyze_table",
  // MongoDB
  "mongo_aggregate",
  "mongo_insert_one",
  "mongo_insert_many",
  "mongo_update_one",
  "mongo_update_many",
  "mongo_delete_one",
  "mongo_delete_many",
  "mongo_create_index",
  "mongo_drop_index",
  // Redis
  "redis_set",
  "redis_mset",
  "redis_del",
  "redis_hset",
  "redis_hdel",
  "redis_sadd",
  "redis_srem",
  "redis_lpush",
  "redis_rpush",
  "redis_lpop",
  "redis_rpop",
  "redis_expire",
  "redis_incr",
  "redis_decr",
  "redis_flushdb",
  // Elasticsearch
  "es_index_doc",
  "es_bulk_index",
  "es_update_doc",
  "es_delete_doc",
  "es_delete_by_query",
  // LDAP
  "ldap_add",
  "ldap_add_bulk",
  "ldap_modify",
  "ldap_delete",
]);

/** Instructions sent to MCP clients. Keep in step with what the code enforces. */
export const SERVER_INSTRUCTIONS = `This server exposes tools for PostgreSQL, MySQL, MongoDB, Redis, Elasticsearch and LDAP.

Connections:
- Call db_status to learn the configured connectionIds, their engine, state and readOnly flag. Pass connectionId explicitly when more than one connection of an engine exists.

Read-only connections (readOnly: true, the default):
- Every tool annotated readOnlyHint: false that writes is refused.
- pg_query and mysql_query accept only SELECT/WITH/VALUES/TABLE/SHOW/EXPLAIN (and DESCRIBE in MySQL), run inside a read-only transaction or session, and refuse functions with side effects that a read-only transaction does not stop (killing sessions, server file access, dblink, session advisory locks, INTO OUTFILE, LOAD_FILE, GET_LOCK).
- mongo_aggregate refuses pipelines containing $out or $merge.
- These checks are a second layer. The reliable control is a database user that only has read privileges.

All connections:
- pg_explain_query and pg_explain_hypothetical_index refuse EXPLAIN ANALYZE, because it executes the statement.
- On a writable connection, pg_query, mysql_query and mongo_aggregate can write.

Safety:
- Never try to route around a readOnly refusal, and never suggest disabling it.
- Before any write: confirm readOnly is false, dry-run the exact target set with a read, report the count, then write, then verify.`;

export function createServer(registry: ConnectionRegistry): FastMCP {
  const server = new FastMCP({
    name: "mcp-server-db",
    version: "0.1.0",
    instructions: SERVER_INSTRUCTIONS,
  });

  // Annotate every tool with readOnlyHint in one place instead of in each register file.
  const addTool = server.addTool.bind(server);
  server.addTool = ((tool: Parameters<typeof addTool>[0]) => {
    const mayWrite = TOOLS_THAT_MAY_WRITE.has(tool.name);
    addTool({
      ...tool,
      annotations: {
        readOnlyHint: !mayWrite,
        ...(mayWrite ? { destructiveHint: true } : {}),
        ...tool.annotations,
      },
    });
  }) as typeof server.addTool;

  registerStatusTools(server, registry);
  registerPostgresTools(server, registry);
  registerRedisTools(server, registry);
  registerElasticsearchTools(server, registry);
  registerMySqlTools(server, registry);
  registerMongoDbTools(server, registry);
  registerLdapTools(server, registry);

  return server;
}
