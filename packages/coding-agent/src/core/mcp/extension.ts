import type { TSchema } from "typebox";
import { getMcpConfigPath } from "../../config.ts";
import type { ExtensionAPI, ExtensionFactory } from "../extensions/types.ts";
import { type McpCallToolResult, McpClient } from "./client.ts";
import { loadMcpConfig } from "./config.ts";

export interface McpExtensionOptions {
	/** Path to mcp.json. Defaults to `~/.pi/mcp.json`. */
	configPath?: string;
	/** Timeout for each server's initialize handshake. */
	connectTimeoutMs?: number;
}

interface McpToolEntry {
	client: McpClient;
	mcpToolName: string;
	serverName: string;
	autoStart: boolean;
	description: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Build a unique, provider-safe tool name like `mcp__server__tool`. */
function makeToolName(serverName: string, mcpToolName: string, taken: Set<string>): string {
	const sanitize = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
	const base = `mcp__${sanitize(serverName)}__${sanitize(mcpToolName)}`.slice(0, 64);
	if (!taken.has(base)) return base;
	let counter = 2;
	let candidate = base;
	while (taken.has(candidate)) {
		const suffix = `_${counter++}`;
		candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
	}
	return candidate;
}

/** MCP input schemas are JSON Schema; fall back to an empty object schema. */
function normalizeSchema(inputSchema: Record<string, unknown> | undefined): TSchema {
	if (isRecord(inputSchema) && (inputSchema.type === "object" || isRecord(inputSchema.properties))) {
		return inputSchema as unknown as TSchema;
	}
	return { type: "object", properties: {} } as unknown as TSchema;
}

function firstLine(text: string, max = 60): string {
	const line = text.split("\n", 1)[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Convert an MCP tool result into pi's tool result. Text and image blocks map
 * directly; anything else is serialized to text. `isError` results are thrown so
 * the agent surfaces them as a failed tool call.
 */
function toToolResult(result: McpCallToolResult): {
	content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	details: unknown;
} {
	const content = result.content.map((block) => {
		if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
			return { type: "image" as const, data: block.data, mimeType: block.mimeType };
		}
		if (typeof block.text === "string") {
			return { type: "text" as const, text: block.text };
		}
		return { type: "text" as const, text: JSON.stringify(block) };
	});

	if (result.isError) {
		const text = content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n");
		throw new Error(text || "MCP tool returned an error");
	}

	return {
		content: content.length > 0 ? content : [{ type: "text", text: "(no content)" }],
		details: undefined,
	};
}

/**
 * Built-in extension that exposes MCP servers defined in `~/.pi/mcp.json` as
 * agent tools and adds a `/mcp` command to toggle them per session.
 *
 * Tools are disabled by default; a server marked `"autoStart": true` has its
 * tools enabled automatically at session start.
 */
export function createMcpExtension(options: McpExtensionOptions = {}): ExtensionFactory {
	return async (pi: ExtensionAPI) => {
		const configPath = options.configPath ?? getMcpConfigPath();
		const { servers, errors } = loadMcpConfig(configPath);
		const startupErrors = [...errors];
		const clients: McpClient[] = [];
		const connected = new Set<string>();
		const serverNames = servers.map((server) => server.name);
		// Insertion order matters for stable listing; Map preserves it.
		const tools = new Map<string, McpToolEntry>();
		const takenNames = new Set<string>();

		await Promise.all(
			servers.map(async (server) => {
				const client = new McpClient({
					name: server.name,
					command: server.command,
					args: server.args,
					env: server.env,
					cwd: server.cwd,
					connectTimeoutMs: options.connectTimeoutMs,
					requestTimeoutMs: server.timeout,
				});
				try {
					await client.connect();
					const mcpTools = await client.listTools();
					clients.push(client);
					connected.add(server.name);
					for (const mcpTool of mcpTools) {
						const toolName = makeToolName(server.name, mcpTool.name, takenNames);
						takenNames.add(toolName);
						tools.set(toolName, {
							client,
							mcpToolName: mcpTool.name,
							serverName: server.name,
							autoStart: server.autoStart === true,
							description: mcpTool.description,
						});
						pi.registerTool({
							name: toolName,
							label: `${server.name}: ${mcpTool.name}`,
							description: mcpTool.description ?? `MCP tool "${mcpTool.name}" from server "${server.name}".`,
							parameters: normalizeSchema(mcpTool.inputSchema),
							execute: async (_toolCallId, params) => {
								const callResult = await client.callTool(mcpTool.name, isRecord(params) ? params : {});
								return toToolResult(callResult);
							},
						});
					}
				} catch (err) {
					startupErrors.push(`"${server.name}": ${err instanceof Error ? err.message : String(err)}`);
					client.close();
				}
			}),
		);

		const setEnabled = (toolNames: string[], enabled: boolean) => {
			const active = new Set(pi.getActiveTools());
			for (const name of toolNames) {
				if (enabled) {
					active.add(name);
				} else {
					active.delete(name);
				}
			}
			pi.setActiveTools([...active]);
		};

		const resolveTargets = (token: string): string[] => {
			if (token === "all") return [...tools.keys()];
			if (tools.has(token)) return [token];
			const byServer = [...tools.entries()].filter(([, entry]) => entry.serverName === token).map(([name]) => name);
			return byServer;
		};

		const buildStatus = (): string => {
			if (serverNames.length === 0) {
				return `No MCP servers configured. Add servers to ${configPath}.`;
			}
			const active = new Set(pi.getActiveTools());
			const lines: string[] = [];
			for (const name of serverNames) {
				const serverTools = [...tools.entries()].filter(([, entry]) => entry.serverName === name);
				const status = connected.has(name) ? "" : " (not connected)";
				lines.push(`${name}${status}`);
				if (serverTools.length === 0 && connected.has(name)) {
					lines.push("  (no tools)");
				}
				for (const [toolName] of serverTools) {
					lines.push(`  ${active.has(toolName) ? "[x]" : "[ ]"} ${toolName}`);
				}
			}
			if (startupErrors.length > 0) {
				lines.push("", "Errors:");
				for (const error of startupErrors) {
					lines.push(`  ${error}`);
				}
			}
			return lines.join("\n");
		};

		// Reset to defaults on every session start so each invocation begins from
		// the configured baseline: autoStart servers on, everything else off.
		pi.on("session_start", (_event, ctx) => {
			const active = new Set(pi.getActiveTools());
			for (const [toolName, entry] of tools) {
				if (entry.autoStart) {
					active.add(toolName);
				} else {
					active.delete(toolName);
				}
			}
			pi.setActiveTools([...active]);

			if (startupErrors.length > 0) {
				ctx.ui.notify(`MCP: ${startupErrors.length} server error(s). Run /mcp for details.`, "warning");
			}
		});

		pi.on("session_shutdown", () => {
			for (const client of clients) {
				client.close();
			}
		});

		pi.registerCommand("mcp", {
			description: "Enable/disable MCP tools (/mcp, /mcp list, /mcp enable <tool|server|all>, /mcp disable ...)",
			handler: async (args, ctx) => {
				const trimmed = args.trim();
				const [subcommand, ...rest] = trimmed.split(/\s+/);
				const target = rest.join(" ").trim();

				if (tools.size === 0 && (subcommand === "" || subcommand === "list" || subcommand === "status")) {
					ctx.ui.notify(buildStatus(), startupErrors.length > 0 ? "warning" : "info");
					return;
				}

				if (subcommand === "enable" || subcommand === "on" || subcommand === "disable" || subcommand === "off") {
					if (!target) {
						ctx.ui.notify(`Usage: /mcp ${subcommand} <tool|server|all>`, "warning");
						return;
					}
					const targets = resolveTargets(target);
					if (targets.length === 0) {
						ctx.ui.notify(`No MCP tools match "${target}".`, "warning");
						return;
					}
					const enable = subcommand === "enable" || subcommand === "on";
					setEnabled(targets, enable);
					ctx.ui.notify(`${enable ? "Enabled" : "Disabled"} ${targets.length} MCP tool(s).`, "info");
					return;
				}

				if (subcommand === "list" || subcommand === "status") {
					ctx.ui.notify(buildStatus(), startupErrors.length > 0 ? "warning" : "info");
					return;
				}

				if (subcommand !== "") {
					ctx.ui.notify(`Unknown /mcp subcommand "${subcommand}". Use list, enable, or disable.`, "warning");
					return;
				}

				// Bare `/mcp`: interactive toggle when a UI is available, else print status.
				if (!ctx.hasUI) {
					ctx.ui.notify(buildStatus(), startupErrors.length > 0 ? "warning" : "info");
					return;
				}

				while (true) {
					const active = new Set(pi.getActiveTools());
					const entries = [...tools.entries()];
					const labels = entries.map(([toolName, entry]) => {
						const mark = active.has(toolName) ? "[x]" : "[ ]";
						const description = entry.description ? ` - ${firstLine(entry.description)}` : "";
						return `${mark} ${toolName}${description}`;
					});
					labels.push("Done");
					const choice = await ctx.ui.select("Toggle MCP tools", labels);
					if (!choice || choice === "Done") {
						break;
					}
					const index = labels.indexOf(choice);
					if (index < 0 || index >= entries.length) {
						break;
					}
					const [toolName] = entries[index]!;
					setEnabled([toolName], !active.has(toolName));
				}
			},
		});
	};
}
