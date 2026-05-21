// Minimal MCP stdio server used by tests. Speaks newline-delimited JSON-RPC 2.0
// and implements initialize, tools/list, and tools/call for a few echo tools.

let buffer = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let newlineIndex = buffer.indexOf("\n");
	while (newlineIndex >= 0) {
		const line = buffer.slice(0, newlineIndex).trim();
		buffer = buffer.slice(newlineIndex + 1);
		if (line) handle(line);
		newlineIndex = buffer.indexOf("\n");
	}
});

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(line) {
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		return;
	}

	if (message.method === "initialize") {
		send({
			jsonrpc: "2.0",
			id: message.id,
			result: {
				protocolVersion: "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "echo-server", version: "1.0.0" },
			},
		});
		return;
	}

	if (message.method === "notifications/initialized") {
		return;
	}

	if (message.method === "tools/list") {
		send({
			jsonrpc: "2.0",
			id: message.id,
			result: {
				tools: [
					{
						name: "echo",
						description: "Echo back the message",
						inputSchema: {
							type: "object",
							properties: { message: { type: "string" } },
							required: ["message"],
						},
					},
					{
						name: "add",
						description: "Add two numbers",
						inputSchema: {
							type: "object",
							properties: { a: { type: "number" }, b: { type: "number" } },
							required: ["a", "b"],
						},
					},
					{
						name: "boom",
						description: "Always returns an error result",
						inputSchema: { type: "object", properties: {} },
					},
				],
			},
		});
		return;
	}

	if (message.method === "tools/call") {
		const params = message.params || {};
		const args = params.arguments || {};
		if (params.name === "echo") {
			send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: String(args.message ?? "") }] } });
			return;
		}
		if (params.name === "add") {
			send({
				jsonrpc: "2.0",
				id: message.id,
				result: { content: [{ type: "text", text: String((args.a ?? 0) + (args.b ?? 0)) }] },
			});
			return;
		}
		if (params.name === "boom") {
			send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "kaboom" }], isError: true } });
			return;
		}
		send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Unknown tool: ${params.name}` } });
		return;
	}

	if (typeof message.id !== "undefined") {
		send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Unknown method: ${message.method}` } });
	}
}
