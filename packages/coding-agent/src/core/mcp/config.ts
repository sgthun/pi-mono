import { existsSync, readFileSync } from "node:fs";

/**
 * Configuration for a single MCP server, as written in `~/.pi/mcp.json`.
 *
 * Only the stdio transport is supported: `command` is spawned with `args`.
 */
export interface McpServerConfig {
	command: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	/** When true, this server's tools are enabled automatically at session start. */
	autoStart?: boolean;
	/** When true, the server is ignored entirely. */
	disabled?: boolean;
	/** Per-request timeout in milliseconds for tools/list and tools/call. */
	timeout?: number;
}

export interface ResolvedMcpServer extends McpServerConfig {
	name: string;
}

export interface LoadedMcpConfig {
	servers: ResolvedMcpServer[];
	/** Human-readable problems found while reading or validating the config. */
	errors: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStringRecord(value: unknown): Record<string, string> | undefined {
	if (!isRecord(value)) return undefined;
	const result: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "string") {
			result[key] = entry;
		}
	}
	return result;
}

/**
 * Read and validate `~/.pi/mcp.json` (or any path passed in).
 *
 * A missing file is not an error: it yields zero servers. Invalid entries are
 * skipped and reported in `errors` so a single bad server cannot break startup.
 *
 * Expected shape:
 * ```json
 * {
 *   "mcpServers": {
 *     "my-server": { "command": "npx", "args": ["-y", "pkg"], "autoStart": true }
 *   }
 * }
 * ```
 */
export function loadMcpConfig(configPath: string): LoadedMcpConfig {
	if (!existsSync(configPath)) {
		return { servers: [], errors: [] };
	}

	let raw: string;
	try {
		raw = readFileSync(configPath, "utf-8");
	} catch (err) {
		return {
			servers: [],
			errors: [`Failed to read ${configPath}: ${err instanceof Error ? err.message : String(err)}`],
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		return {
			servers: [],
			errors: [`Invalid JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`],
		};
	}

	if (!isRecord(parsed)) {
		return { servers: [], errors: [`${configPath} must contain a JSON object`] };
	}

	const serversField = parsed.mcpServers;
	if (serversField === undefined) {
		return { servers: [], errors: [] };
	}
	if (!isRecord(serversField)) {
		return { servers: [], errors: [`"mcpServers" in ${configPath} must be an object`] };
	}

	const servers: ResolvedMcpServer[] = [];
	const errors: string[] = [];

	for (const [name, entry] of Object.entries(serversField)) {
		if (!isRecord(entry)) {
			errors.push(`MCP server "${name}" must be an object`);
			continue;
		}
		if (entry.disabled === true) {
			continue;
		}
		if (typeof entry.command !== "string" || entry.command.trim() === "") {
			errors.push(`MCP server "${name}" is missing a "command" string`);
			continue;
		}
		const args = Array.isArray(entry.args)
			? entry.args.filter((arg): arg is string => typeof arg === "string")
			: undefined;
		servers.push({
			name,
			command: entry.command,
			args,
			env: parseStringRecord(entry.env),
			cwd: typeof entry.cwd === "string" ? entry.cwd : undefined,
			autoStart: entry.autoStart === true,
			timeout: typeof entry.timeout === "number" ? entry.timeout : undefined,
		});
	}

	return { servers, errors };
}
