import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getModel } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMcpExtension } from "../src/core/mcp/index.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const ECHO_SERVER = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));

describe("MCP extension", () => {
	let tempDir: string;
	let agentDir: string;
	let configPath: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-mcp-ext-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		configPath = join(tempDir, "mcp.json");
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	function writeConfig(autoStart: boolean): void {
		writeFileSync(
			configPath,
			JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [ECHO_SERVER], autoStart } } }),
		);
	}

	async function buildSession() {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [createMcpExtension({ configPath })],
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-5")!,
			settingsManager,
			sessionManager,
			resourceLoader,
		});
		await session.bindExtensions({});
		return session;
	}

	it("registers MCP tools with namespaced names, disabled by default", async () => {
		writeConfig(false);
		const session = await buildSession();

		const toolNames = session.getAllTools().map((tool) => tool.name);
		expect(toolNames).toContain("mcp__echo__echo");
		expect(toolNames).toContain("mcp__echo__add");

		const active = session.getActiveToolNames();
		expect(active).not.toContain("mcp__echo__echo");
		expect(active).not.toContain("mcp__echo__add");
		// Built-in tools remain active.
		expect(active).toContain("read");

		session.dispose();
	});

	it("auto-enables tools when the server sets autoStart", async () => {
		writeConfig(true);
		const session = await buildSession();

		const active = session.getActiveToolNames();
		expect(active).toContain("mcp__echo__echo");
		expect(active).toContain("mcp__echo__add");

		session.dispose();
	});

	it("executes an MCP tool through the registered agent tool", async () => {
		writeConfig(true);
		const session = await buildSession();

		const tool = session.getToolDefinition("mcp__echo__echo");
		expect(tool).toBeDefined();
		const result = await tool!.execute("call-1", { message: "from agent" }, undefined, undefined, {} as never);
		expect(result.content[0]).toMatchObject({ type: "text", text: "from agent" });

		session.dispose();
	});

	it("registers the /mcp command", async () => {
		writeConfig(false);
		const session = await buildSession();
		const commands = session.extensionRunner.getRegisteredCommands().map((command) => command.name);
		expect(commands).toContain("mcp");
		session.dispose();
	});
});
