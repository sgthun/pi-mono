import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { APP_NAME, VERSION } from "../../config.ts";
import { spawnProcess } from "../../utils/child-process.ts";

/** Latest MCP protocol revision this client advertises during the handshake. */
const PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** A single tool advertised by an MCP server. `inputSchema` is a JSON Schema object. */
export interface McpToolDefinition {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

/** One content block returned by an MCP `tools/call`. Mirrors the MCP content union loosely. */
export interface McpContentBlock {
	type: string;
	text?: string;
	data?: string;
	mimeType?: string;
	[key: string]: unknown;
}

export interface McpCallToolResult {
	content: McpContentBlock[];
	isError?: boolean;
}

export interface McpClientOptions {
	/** Server name from mcp.json, used in error messages. */
	name: string;
	command: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	/** Timeout for the initialize handshake. */
	connectTimeoutMs?: number;
	/** Timeout for tools/list and tools/call requests. */
	requestTimeoutMs?: number;
}

interface JsonRpcMessage {
	jsonrpc?: string;
	id?: number | string | null;
	method?: string;
	result?: unknown;
	error?: { code?: number; message?: string };
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Minimal Model Context Protocol client speaking JSON-RPC 2.0 over a stdio
 * subprocess. Messages are newline-delimited JSON, one object per line.
 *
 * This intentionally implements only the slice pi needs: the initialize
 * handshake, tools/list, and tools/call. It does not support the HTTP/SSE
 * transports or server-initiated requests.
 */
export class McpClient {
	readonly serverName: string;
	private readonly command: string;
	private readonly args: string[];
	private readonly env: Record<string, string> | undefined;
	private readonly cwd: string | undefined;
	private readonly connectTimeoutMs: number;
	private readonly requestTimeoutMs: number;
	private child: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
	private nextId = 1;
	private readonly pending = new Map<number, PendingRequest>();
	private buffer = "";
	private closed = false;
	private serverInfo: { name?: string; version?: string } | undefined;

	constructor(options: McpClientOptions) {
		this.serverName = options.name;
		this.command = options.command;
		this.args = options.args ?? [];
		this.env = options.env;
		this.cwd = options.cwd;
		this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	}

	/** Spawn the server and perform the MCP initialize handshake. */
	async connect(): Promise<void> {
		const child = spawnProcess(this.command, this.args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: this.env ? { ...process.env, ...this.env } : process.env,
			cwd: this.cwd,
		}) as unknown as ChildProcessByStdio<Writable, Readable, Readable>;
		this.child = child;

		child.on("error", (err) => {
			this.failAll(new Error(`failed to start: ${err.message}`));
		});
		child.on("exit", (code) => {
			if (!this.closed) {
				this.failAll(new Error(`exited unexpectedly (code ${code ?? "unknown"})`));
			}
		});
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => this.onData(chunk));
		// Drain stderr so the server does not block on a full pipe. We do not surface it.
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", () => {});

		const result = (await this.request(
			"initialize",
			{
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: APP_NAME, version: VERSION },
			},
			this.connectTimeoutMs,
		)) as { serverInfo?: { name?: string; version?: string } } | undefined;
		this.serverInfo = result?.serverInfo;
		this.notify("notifications/initialized");
	}

	getServerInfo(): { name?: string; version?: string } | undefined {
		return this.serverInfo;
	}

	/** List all tools, following pagination cursors until exhausted. */
	async listTools(): Promise<McpToolDefinition[]> {
		const tools: McpToolDefinition[] = [];
		let cursor: string | undefined;
		do {
			const result = (await this.request("tools/list", cursor ? { cursor } : {}, this.requestTimeoutMs)) as
				| { tools?: McpToolDefinition[]; nextCursor?: string }
				| undefined;
			if (Array.isArray(result?.tools)) {
				tools.push(...result.tools);
			}
			cursor = result?.nextCursor;
		} while (cursor);
		return tools;
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<McpCallToolResult> {
		const result = (await this.request("tools/call", { name, arguments: args ?? {} }, this.requestTimeoutMs)) as
			| McpCallToolResult
			| undefined;
		return { content: Array.isArray(result?.content) ? result.content : [], isError: result?.isError };
	}

	/** Terminate the subprocess and reject any in-flight requests. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.failAll(new Error("connection closed"));
		const child = this.child;
		this.child = undefined;
		if (child) {
			child.stdin.end();
			child.kill();
		}
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		let newlineIndex = this.buffer.indexOf("\n");
		while (newlineIndex >= 0) {
			const line = this.buffer.slice(0, newlineIndex).trim();
			this.buffer = this.buffer.slice(newlineIndex + 1);
			if (line) {
				this.handleMessage(line);
			}
			newlineIndex = this.buffer.indexOf("\n");
		}
	}

	private handleMessage(line: string): void {
		let message: JsonRpcMessage;
		try {
			message = JSON.parse(line) as JsonRpcMessage;
		} catch {
			return;
		}
		if (typeof message.id !== "number") {
			// Server notification or request. This client does not act on them.
			return;
		}
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		clearTimeout(pending.timer);
		if (message.error) {
			pending.reject(new Error(message.error.message ?? "request failed"));
		} else {
			pending.resolve(message.result);
		}
	}

	private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
		const child = this.child;
		if (!child || this.closed) {
			return Promise.reject(new Error("not connected"));
		}
		const id = this.nextId++;
		const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`request "${method}" timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			child.stdin.write(payload, (err) => {
				if (err) {
					this.pending.delete(id);
					clearTimeout(timer);
					reject(new Error(`write failed: ${err.message}`));
				}
			});
		});
	}

	private notify(method: string): void {
		const child = this.child;
		if (!child || this.closed) return;
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
	}

	private failAll(error: Error): void {
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
	}
}
