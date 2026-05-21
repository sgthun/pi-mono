import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { McpClient } from "../src/core/mcp/client.ts";

const ECHO_SERVER = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));

describe("McpClient", () => {
	it("connects, lists tools, and calls tools over stdio", async () => {
		const client = new McpClient({ name: "echo", command: process.execPath, args: [ECHO_SERVER] });
		await client.connect();
		try {
			expect(client.getServerInfo()?.name).toBe("echo-server");

			const tools = await client.listTools();
			expect(tools.map((tool) => tool.name).sort()).toEqual(["add", "boom", "echo"]);

			const echo = await client.callTool("echo", { message: "hello" });
			expect(echo.isError).toBeFalsy();
			expect(echo.content[0]).toMatchObject({ type: "text", text: "hello" });

			const add = await client.callTool("add", { a: 2, b: 40 });
			expect(add.content[0]).toMatchObject({ type: "text", text: "42" });

			const boom = await client.callTool("boom", {});
			expect(boom.isError).toBe(true);
			expect(boom.content[0]).toMatchObject({ type: "text", text: "kaboom" });
		} finally {
			client.close();
		}
	});

	it("rejects connect when the server exits before responding", async () => {
		const client = new McpClient({
			name: "dead",
			command: process.execPath,
			args: ["-e", "process.exit(0)"],
			connectTimeoutMs: 3000,
		});
		await expect(client.connect()).rejects.toThrow();
		client.close();
	});

	it("rejects connect when the command does not exist", async () => {
		const client = new McpClient({
			name: "missing",
			command: "this-command-does-not-exist-pi-mcp",
			connectTimeoutMs: 3000,
		});
		await expect(client.connect()).rejects.toThrow();
		client.close();
	});
});
