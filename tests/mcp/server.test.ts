import { describe, it, expect, vi } from "vitest";
import { FastMCP } from "fastmcp";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createServer, TOOLS_THAT_MAY_WRITE, SERVER_INSTRUCTIONS } from "../../src/mcp/server.js";

const toolsDir = join(__dirname, "../../src/tools");

/** Tool names whose execute body calls requireWritable, read from the source. */
function toolsCallingRequireWritable(): string[] {
  const names: string[] = [];
  for (const file of readdirSync(toolsDir).filter((f) => f.endsWith("-tools.ts"))) {
    const src = readFileSync(join(toolsDir, file), "utf8");
    for (const block of src.split("server.addTool({").slice(1)) {
      const name = /name: "([^"]+)"/.exec(block)?.[1];
      if (name && block.includes("requireWritable(")) names.push(name);
    }
  }
  return names;
}

describe("createServer", () => {
  it("lists every tool that calls requireWritable as one that may write", () => {
    const guarded = toolsCallingRequireWritable();
    expect(guarded.length).toBeGreaterThan(30);
    for (const name of guarded) expect(TOOLS_THAT_MAY_WRITE.has(name), name).toBe(true);
  });

  it("annotates tools with readOnlyHint", () => {
    const tools = new Map<string, { annotations?: Record<string, unknown> }>();
    const original = FastMCP.prototype.addTool;
    const spy = vi.spyOn(FastMCP.prototype, "addTool").mockImplementation(function (this: FastMCP, tool) {
      tools.set(tool.name, tool as never);
      return original.call(this, tool);
    });
    createServer({} as never);
    spy.mockRestore();
    expect(tools.get("pg_execute_sql")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get("mongo_aggregate")?.annotations).toMatchObject({ readOnlyHint: false });
    expect(tools.get("pg_list_tables")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.get("redis_get")?.annotations).toMatchObject({ readOnlyHint: true });
    for (const name of TOOLS_THAT_MAY_WRITE) expect(tools.has(name), `${name} is registered`).toBe(true);
  });

  it("instructions describe the checks the code performs", () => {
    expect(SERVER_INSTRUCTIONS).toContain("$out or $merge");
    expect(SERVER_INSTRUCTIONS).toContain("EXPLAIN ANALYZE");
    expect(SERVER_INSTRUCTIONS).not.toContain("$lookup");
  });
});
