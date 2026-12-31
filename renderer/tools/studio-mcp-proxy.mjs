#!/usr/bin/env node
// Lightweight zero-dependency stdio -> StreamableHTTP proxy for Video Studio V5 native /mcp.
// Allows desktop MCP clients that require stdio transport (e.g. Claude Desktop) to talk
// directly to your Video Studio V5 /mcp endpoint without middleware stripping
// native ImageContent, AudioContent, EmbeddedResource, or ResourceLink blocks.
//
// Env vars:
//   STUDIO_MCP_URL             (default: http://127.0.0.1:8788/mcp)
//   STUDIO_MCP_API_KEY         (required; recommend least-privilege ai_inspector_readonly key)
//   STUDIO_MCP_CLIENT_PROFILE  (optional: auto|gemini|claude|chatgpt|raw_mcp|links_only)

import readline from 'node:readline';

const MCP_URL = process.env.STUDIO_MCP_URL || 'http://127.0.0.1:8788/mcp';
const API_KEY = process.env.STUDIO_MCP_API_KEY || '';
const CLIENT_PROFILE = process.env.STUDIO_MCP_CLIENT_PROFILE || 'auto';

if (!API_KEY) {
  process.stderr.write('ERROR: STUDIO_MCP_API_KEY environment variable is required.\n');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

async function forwardMessage(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    process.stderr.write(`proxy: invalid JSON input: ${e.message}\n`);
    return;
  }

  // Notifications have no id; server may return 202/204 with empty body
  const isNotification = parsed.id === undefined || parsed.id === null;
  try {
    const res = await fetch(MCP_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept': 'application/json, text/event-stream',
        'authorization': `Bearer ${API_KEY}`,
        'x-mcp-client-profile': CLIENT_PROFILE,
      },
      body: JSON.stringify(parsed),
    });

    const contentType = String(res.headers.get('content-type') || '');
    const text = await res.text();
    if (isNotification && (res.status === 202 || res.status === 204 || !text.trim())) {
      return;
    }

    if (!res.ok) {
      if (!isNotification) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32000, message: `HTTP ${res.status}: ${text.slice(0, 300)}` },
        }) + '\n');
      }
      return;
    }

    if (contentType.includes('text/event-stream')) {
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data && data !== '[DONE]') process.stdout.write(data + '\n');
        }
      }
    } else if (text.trim()) {
      process.stdout.write(text.trim() + '\n');
    }
  } catch (err) {
    if (!isNotification) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        error: { code: -32001, message: `Proxy fetch failed: ${err.message}` },
      }) + '\n');
    }
  }
}

rl.on('line', (line) => {
  forwardMessage(line);
});
