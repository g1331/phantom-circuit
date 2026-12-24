#!/usr/bin/env node
/**
 * Thin zero-dependency stdio-to-HTTP MCP proxy.
 * Connects any stdio-only MCP/ACP client to Phantom Circuit's loopback-only
 * scoped Host MCP server using PHANTOM_MCP_URL and PHANTOM_MCP_TOKEN.
 */
import { createInterface } from 'node:readline';

const urlRaw = process.env.PHANTOM_MCP_URL?.trim();
const token = process.env.PHANTOM_MCP_TOKEN?.trim();

function writeOut(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

if (!urlRaw || !token) {
  process.stderr.write('PHANTOM_MCP_URL and PHANTOM_MCP_TOKEN are required\n');
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(urlRaw);
} catch {
  process.stderr.write('PHANTOM_MCP_URL is not a valid URL\n');
  process.exit(1);
}

const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]', 'host.docker.internal']);
if (parsedUrl.protocol !== 'http:' || !allowedHosts.has(parsedUrl.hostname.toLowerCase())) {
  process.stderr.write('PHANTOM_MCP_URL must target a local loopback Host MCP endpoint\n');
  process.exit(1);
}

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let queue = Promise.resolve();

async function forwardMessage(rawLine) {
  const line = rawLine.trim();
  if (!line) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    writeOut({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: invalid JSON on stdio' },
    });
    return;
  }

  const hasId =
    message &&
    typeof message === 'object' &&
    !Array.isArray(message) &&
    'id' in message &&
    message.id !== undefined;

  try {
    const response = await fetch(parsedUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        Connection: 'close',
      },
      body: JSON.stringify(message),
    });

    if (response.status === 202 || response.status === 204) {
      return;
    }

    const text = await response.text();
    if (!text.trim()) {
      if (hasId && !response.ok) {
        writeOut({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: `Host MCP HTTP error ${response.status}` },
        });
      }
      return;
    }

    try {
      const payload = JSON.parse(text);
      if (hasId || Array.isArray(message)) {
        // Ensure error responses preserve the originating request id when missing.
        if (
          hasId &&
          payload &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          payload.id === null
        ) {
          payload.id = message.id;
        }
        writeOut(payload);
      }
    } catch {
      if (hasId) {
        writeOut({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: -32000,
            message: `Invalid JSON response from Host MCP (${response.status})`,
          },
        });
      }
    }
  } catch (error) {
    if (hasId) {
      writeOut({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32000,
          message: `Host MCP transport error: ${error instanceof Error ? error.message : String(error)}`,
        },
      });
    }
  }
}

rl.on('line', (line) => {
  queue = queue.then(() => forwardMessage(line));
});

rl.on('close', () => {
  void queue.finally(() => {
    process.exitCode = 0;
  });
});
