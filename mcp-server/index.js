#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const PORT = Number(process.env.MOBBIN_MCP_PORT || 41999);
const HOST = '127.0.0.1';
const RPC_TIMEOUT_MS = 30000;

let activeExtSocket = null;
let bridgeIsPrimary = false;
const pending = new Map();

function callExtensionDirect(method, params) {
  return new Promise((resolve, reject) => {
    if (!activeExtSocket || activeExtSocket.readyState !== 1) {
      reject(
        new Error(
          'Mobbin Unlocker Chrome extension is not connected. Open Chrome with the extension enabled (and reload it in chrome://extensions if just updated).'
        )
      );
      return;
    }

    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Extension RPC timed out after ${RPC_TIMEOUT_MS}ms (${method})`));
    }, RPC_TIMEOUT_MS);

    pending.set(id, { resolve, reject, timer });
    activeExtSocket.send(JSON.stringify({ type: 'request', id, method, params }));
  });
}

async function callExtensionForward(method, params) {
  const res = await fetch(`http://${HOST}:${PORT}/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params })
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Bridge HTTP ${res.status}`);
  }
  return data.result;
}

async function callBridge(method, params = {}) {
  if (bridgeIsPrimary) return callExtensionDirect(method, params);
  return callExtensionForward(method, params);
}

function startBridgeServer() {
  return new Promise((resolve) => {
    const httpServer = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, extensionConnected: Boolean(activeExtSocket && activeExtSocket.readyState === 1) }));
        return;
      }

      if (req.method === 'POST' && req.url === '/rpc') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', async () => {
          try {
            const { method, params } = JSON.parse(body || '{}');
            const result = await callExtensionDirect(method, params || {});
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }));
          }
        });
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    const wss = new WebSocketServer({ server: httpServer });
    wss.on('connection', (socket) => {
      activeExtSocket = socket;

      socket.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch (_) {
          return;
        }
        if (msg.type === 'ping') {
          socket.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }
        if (msg.type === 'response' && msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.error || 'Extension error'));
        }
      });

      socket.on('close', () => {
        if (activeExtSocket === socket) activeExtSocket = null;
      });
    });

    httpServer.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        bridgeIsPrimary = false;
        resolve(false);
        return;
      }
      resolve(false);
    });

    httpServer.listen(PORT, HOST, () => {
      bridgeIsPrimary = true;
      resolve(true);
    });
  });
}

const TOOLS = [
  {
    name: 'mobbin_status',
    description:
      'Check if the Mobbin Unlocker Chrome extension is connected to the MCP bridge and whether Mobbin is reachable with the user session.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'mobbin_search_apps',
    description:
      'Search Mobbin for apps/references by keyword (e.g. "fintech", "onboarding", "revolut", "paywall"). Returns app names, platforms, IDs, and direct screen URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keyword or app name' },
        platform: {
          type: 'string',
          enum: ['ios', 'android', 'web'],
          description: 'Target platform (default: ios)'
        },
        limit: { type: 'number', description: 'Max apps to return (1-30, default 10)' }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'mobbin_get_app_screens',
    description:
      'Unlock and list all screens (including PRO/locked screens) for a Mobbin app given its URL or appId. Returns screenIds and metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        appUrl: { type: 'string', description: 'Full Mobbin app URL (e.g. https://mobbin.com/apps/.../.../screens)' },
        appId: { type: 'string', description: 'Mobbin app UUID (alternative to appUrl)' },
        offset: { type: 'number', description: 'Pagination offset (default 0)' },
        limit: { type: 'number', description: 'Max screens to return (1-200, default 50)' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'mobbin_get_screen_images',
    description:
      'Unlock and fetch image URLs (360w/720w/1920w) and UI tags for up to 10 Mobbin screenIds. Prefer saveToDir to save images locally without filling context, or set includeImage=true (max 4 inline images) for direct visual inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        screenIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of Mobbin screen UUIDs (max 10)'
        },
        resolution: {
          type: 'string',
          enum: ['thumb', 'mid', 'full'],
          description: 'Image resolution for saveToDir or includeImage: thumb (360w), mid (720w, default), or full (1920w)'
        },
        includeImage: {
          type: 'boolean',
          description: 'When true, returns up to 4 inline base64 images so vision-capable AI agents can see them directly'
        },
        saveToDir: {
          type: 'string',
          description: 'Optional local directory path to download the unlocked images into (avoids context bloat)'
        }
      },
      required: ['screenIds'],
      additionalProperties: false
    }
  }
];

const mcpServer = new Server(
  { name: 'mobbin-unlocker', version: '0.3.0' },
  { capabilities: { tools: {} } }
);

mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  try {
    switch (name) {
      case 'mobbin_status': {
        const result = await callBridge('status', {});
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'mobbin_search_apps': {
        const result = await callBridge('search_apps', args);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'mobbin_get_app_screens': {
        const result = await callBridge('get_app_screens', args);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'mobbin_get_screen_images': {
        const result = await callBridge('get_screen_images', args);
        const resolution = args.resolution === 'full' ? 'full' : args.resolution === 'thumb' ? 'thumb' : 'mid';
        const saveToDir = typeof args.saveToDir === 'string' && args.saveToDir.trim() ? args.saveToDir.trim() : null;

        if (saveToDir) {
          await fs.mkdir(saveToDir, { recursive: true });
          const downloadOne = async (s) => {
            const url = s.urls && s.urls[resolution];
            if (!url) return;
            const res = await fetch(url);
            if (!res.ok) throw new Error(`Download failed for ${s.screenId}: HTTP ${res.status}`);
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            const ext = ct.includes('webp') ? 'webp' : ct.includes('jpeg') || ct.includes('jpg') ? 'jpg' : 'png';
            const filePath = path.join(saveToDir, `${s.screenId}.${ext}`);
            const buf = Buffer.from(await res.arrayBuffer());
            await fs.writeFile(filePath, buf);
            s.savedPath = filePath;
          };

          const limit = 4;
          let cursor = 0;
          await Promise.all(
            Array.from({ length: Math.min(limit, result.screens.length) }, async () => {
              while (cursor < result.screens.length) {
                const idx = cursor++;
                await downloadOne(result.screens[idx]);
              }
            })
          );
        }

        const content = [];
        const metadata = result.screens.map((s) => ({
          screenId: s.screenId,
          tags: s.tags,
          urls: s.urls,
          ...(s.savedPath ? { savedPath: s.savedPath } : {})
        }));
        const note =
          args.includeImage && result.screens.length > 4
            ? 'Inline base64 images capped at 4 per call to protect context size; use saveToDir for larger batches.'
            : undefined;
        content.push({
          type: 'text',
          text: JSON.stringify({ count: result.count, ...(note ? { note } : {}), screens: metadata }, null, 2)
        });
        for (const s of result.screens) {
          if (s.image && s.image.base64) {
            content.push({
              type: 'image',
              data: s.image.base64,
              mimeType: s.image.mimeType || 'image/png'
            });
          }
        }
        return { content };
      }
      default:
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown tool: ${name}` }]
        };
    }
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: err && err.message ? err.message : String(err) }]
    };
  }
});

async function main() {
  await startBridgeServer();
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
