import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadMcpConfig } from "../src/core/mcp/config.ts";

describe("loadMcpConfig", () => {
	let tempDir: string;
	let configPath: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-mcp-config-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		configPath = join(tempDir, "mcp.json");
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("returns no servers and no errors when the file is missing", () => {
		const result = loadMcpConfig(configPath);
		expect(result.servers).toEqual([]);
		expect(result.errors).toEqual([]);
	});

	it("parses servers and the autoStart flag", () => {
		writeFileSync(
			configPath,
			JSON.stringify({
				mcpServers: {
					files: { command: "npx", args: ["-y", "server"], autoStart: true, env: { TOKEN: "x" } },
					manual: { command: "python", args: ["server.py"] },
				},
			}),
		);
		const result = loadMcpConfig(configPath);
		expect(result.errors).toEqual([]);
		expect(result.servers).toHaveLength(2);

		const files = result.servers.find((server) => server.name === "files");
		expect(files).toMatchObject({ command: "npx", args: ["-y", "server"], autoStart: true, env: { TOKEN: "x" } });

		const manual = result.servers.find((server) => server.name === "manual");
		expect(manual?.autoStart).toBe(false);
	});

	it("skips disabled servers", () => {
		writeFileSync(
			configPath,
			JSON.stringify({ mcpServers: { off: { command: "npx", disabled: true }, on: { command: "node" } } }),
		);
		const result = loadMcpConfig(configPath);
		expect(result.servers.map((server) => server.name)).toEqual(["on"]);
	});

	it("reports an error for entries missing a command, but keeps valid ones", () => {
		writeFileSync(configPath, JSON.stringify({ mcpServers: { bad: { args: ["x"] }, good: { command: "node" } } }));
		const result = loadMcpConfig(configPath);
		expect(result.servers.map((server) => server.name)).toEqual(["good"]);
		expect(result.errors.join("\n")).toContain('"bad"');
	});

	it("reports invalid JSON", () => {
		writeFileSync(configPath, "{ not json");
		const result = loadMcpConfig(configPath);
		expect(result.servers).toEqual([]);
		expect(result.errors[0]).toContain("Invalid JSON");
	});
});
