# MCP (Model Context Protocol)

Pi can connect to [Model Context Protocol](https://modelcontextprotocol.io) servers and expose their tools to the agent. Servers are defined in `~/.pi/mcp.json`. Their tools are **disabled by default** and enabled per session with the `/mcp` command, or automatically when a server sets `"autoStart": true`.

Only the stdio transport is supported: pi launches a `command` and talks JSON-RPC over its stdin/stdout.

## Table of Contents

- [Configuration](#configuration)
- [autoStart](#autostart)
- [The /mcp command](#the-mcp-command)
- [Tool names](#tool-names)
- [How it works](#how-it-works)

## Configuration

Create `~/.pi/mcp.json` with an `mcpServers` object. Each key is a server name:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"],
      "autoStart": true
    },
    "github": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "ghcr.io/github/github-mcp-server"],
      "env": { "GITHUB_TOKEN": "ghp_..." }
    }
  }
}
```

Per-server fields:

| Field | Type | Description |
|-------|------|-------------|
| `command` | string (required) | Executable to launch the server. |
| `args` | string[] | Arguments passed to `command`. |
| `env` | object | Extra environment variables, merged over the current environment. |
| `cwd` | string | Working directory for the server process. |
| `autoStart` | boolean | When `true`, this server's tools are enabled automatically at session start. Defaults to `false`. |
| `disabled` | boolean | When `true`, the server is ignored entirely. |
| `timeout` | number | Per-request timeout in milliseconds for tool listing and tool calls. |

A missing `~/.pi/mcp.json` is fine; pi simply registers no MCP tools. Invalid entries are skipped and reported via `/mcp` so one bad server cannot break startup.

> **Security:** MCP servers run as local processes with the environment and arguments you configure, and their tools can take arbitrary actions. Only add servers you trust.

## autoStart

Tools are disabled by default so the agent's tool list stays focused. To make a server's tools available immediately without running `/mcp`, set `"autoStart": true` on that server.

The baseline is re-applied at the start of every session (each invocation): `autoStart` servers on, everything else off. Toggles you make with `/mcp` apply to the current session.

## The /mcp command

- `/mcp` — open an interactive toggle list of MCP tools (interactive mode). In non-interactive modes it prints status.
- `/mcp list` — show servers, their tools, and whether each is enabled.
- `/mcp enable <tool|server|all>` — enable a specific tool, every tool from a server, or everything.
- `/mcp disable <tool|server|all>` — disable likewise.

## Tool names

Each MCP tool is registered with the agent as `mcp__<server>__<tool>`, sanitized to a provider-safe character set and truncated if needed. For a server named `filesystem` exposing a `read_file` tool, the agent sees `mcp__filesystem__read_file`.

## How it works

MCP support ships as a built-in extension. At startup pi reads `~/.pi/mcp.json`, launches each enabled server, performs the MCP initialize handshake, lists the server's tools, and registers them as agent tools. Tool calls are forwarded to the server and the result content (text and images) is returned to the model. Servers are shut down when the session ends or reloads.

Pass `--no-extensions` to disable MCP along with all other extensions.
