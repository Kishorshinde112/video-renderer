// Single Unified MCP Gateway for Video Studio V5.
// - Routes 4 multimodal inspection tools + MCP Resources directly to native Studio V5 /mcp
//   (preserving ImageContent, AudioContent, EmbeddedResource, ResourceLink verbatim).
// - Routes all other tools (49+ generation, editing, approval, GPU control, lifecycle) to n8n MCP.
// - Stays online when InstaBox is suspended: tools/list, wake_server, get_server_status, pause_server
//   rely only on always-on n8n; Studio inspection calls return STUDIO_SUSPENDED_OR_UNREACHABLE.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const STUDIO_MULTIMODAL_TOOLS = new Set([
  'inspect_frame',
  'inspect_frame_range',
  'get_audio_preview',
  'get_render_result',
  'render_still_v5',
  'start_here',
  'get_recipes',
]);

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function extractCallerKey(req) {
  const xKey = req.headers['x-api-key'];
  if (xKey) return String(xKey).trim();
  const auth = String(req.headers.authorization || '');
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function parseSseOrJson(text, contentType = '') {
  const ct = String(contentType).toLowerCase();
  if (ct.includes('text/event-stream') || text.trimStart().startsWith('event:') || text.trimStart().startsWith('data:')) {
    let last = null;
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const chunk = line.slice(5).trim();
        if (!chunk || chunk === '[DONE]') continue;
        try { last = JSON.parse(chunk); } catch { /* skip keepalive chunks */ }
      }
    }
    if (last) return last;
  }
  return JSON.parse(text);
}

export function unwrapToolArgs(args = {}) {
  const out = (args && typeof args === 'object' && !Array.isArray(args)) ? { ...args } : {};
  if (typeof out.params_json === 'string' && out.params_json.trim()) {
    try {
      const parsed = JSON.parse(out.params_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        delete out.params_json;
        return { ...parsed, ...out };
      }
    } catch {
      // Leave intact if caller passed non-JSON string
    }
  }
  return out;
}

function enhanceMultimodalSchema(tool) {
  const existingProps = tool.inputSchema?.properties || {};
  const flatPropsByTool = {
    inspect_frame: {
      job_id: { type: 'string', description: 'Completed render job ID.' },
      frame: { type: 'integer', minimum: 0, description: 'Zero-based frame index.' },
      timestamp_seconds: { type: 'number', minimum: 0, description: 'Timestamp in seconds (alternative to frame).' },
      preview_resolution: { type: 'string', enum: ['source', '1080p', '720p', '480p', '360p'] },
      max_width: { type: 'integer', minimum: 160, maximum: 2160 },
      include_signed_url: { type: 'boolean', description: 'Default false for direct AI inspection.' },
      client_profile: { type: 'string', enum: ['auto', 'gemini', 'claude', 'chatgpt', 'raw_mcp', 'links_only'] },
      params_json: { type: 'string', description: 'Optional legacy JSON string wrapper (auto-unwrapped).' },
    },
    inspect_frame_range: {
      job_id: { type: 'string', description: 'Completed render job ID.' },
      contact_sheet: { type: 'boolean', description: 'Generate timestamped PNG grid (default 3x3).' },
      sample_count: { type: 'integer', minimum: 1, maximum: 36 },
      start_seconds: { type: 'number', minimum: 0 },
      end_seconds: { type: 'number', minimum: 0 },
      start_frame: { type: 'integer', minimum: 0 },
      end_frame: { type: 'integer', minimum: 0 },
      step: { type: 'integer', minimum: 1 },
      frames: { type: 'array', items: { type: 'integer', minimum: 0 } },
      include_clip: { type: 'boolean' },
      include_audio: { type: 'boolean' },
      include_signed_url: { type: 'boolean', description: 'Default false for direct AI inspection.' },
      client_profile: { type: 'string', enum: ['auto', 'gemini', 'claude', 'chatgpt', 'raw_mcp', 'links_only'] },
      params_json: { type: 'string', description: 'Optional legacy JSON string wrapper (auto-unwrapped).' },
    },
    get_audio_preview: {
      job_id: { type: 'string', description: 'Completed render job ID.' },
      start_seconds: { type: 'number', minimum: 0 },
      duration_seconds: { type: 'number', minimum: 0.5, maximum: 30 },
      include_signed_url: { type: 'boolean' },
      client_profile: { type: 'string', enum: ['auto', 'gemini', 'claude', 'chatgpt', 'raw_mcp', 'links_only'] },
      params_json: { type: 'string', description: 'Optional legacy JSON string wrapper (auto-unwrapped).' },
    },
    get_render_result: {
      job_id: { type: 'string', description: 'Render job ID.' },
      include_signed_url: { type: 'boolean', description: 'Default false; returns ResourceLink to MP4.' },
      params_json: { type: 'string', description: 'Optional legacy JSON string wrapper (auto-unwrapped).' },
    },
  };
  const extra = flatPropsByTool[tool.name] || {};
  return {
    ...tool,
    description: `${tool.description || tool.name} [Direct native multimodal passthrough via Studio V5]`,
    inputSchema: {
      type: 'object',
      properties: { ...existingProps, ...extra },
      additionalProperties: true,
    },
  };
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('REQUEST_TOO_LARGE'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error(`INVALID_JSON: ${e.message}`)); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

function studioSuspendedError(detail = '') {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: {
            code: 'STUDIO_SUSPENDED_OR_UNREACHABLE',
            message: 'Studio server is sleeping or unreachable. Call wake_server first (or wait retry_after_seconds and retry).',
            retry_after_seconds: 15,
            ...(detail ? { detail } : {}),
          },
        }),
      },
    ],
  };
}

export function createUnifiedGateway(config = {}) {
  const gatewayApiKey = config.gatewayApiKey ?? process.env.GATEWAY_API_KEY ?? '';
  const n8nMcpUrl = config.n8nMcpUrl ?? process.env.N8N_MCP_URL ?? '';
  const n8nMcpApiKey = config.n8nMcpApiKey ?? process.env.N8N_MCP_API_KEY ?? '';
  const studioMcpUrl = config.studioMcpUrl ?? process.env.STUDIO_MCP_URL ?? '';
  const studioInspectApiKey = config.studioInspectApiKey ?? process.env.STUDIO_INSPECT_API_KEY ?? '';
  const toolsCacheTtlMs = Number(config.toolsCacheTtlMs ?? process.env.TOOLS_CACHE_TTL_MS ?? 60_000);
  const studioTimeoutMs = Number(config.studioTimeoutMs ?? process.env.STUDIO_TIMEOUT_MS ?? 30_000);
  const n8nTimeoutMs = Number(config.n8nTimeoutMs ?? process.env.N8N_TIMEOUT_MS ?? 120_000);
  const extraToolsRaw = config.extraStudioTools ?? process.env.STUDIO_EXTRA_TOOLS ?? '';
  const extraStudioTools = new Set(
    Array.isArray(extraToolsRaw)
      ? extraToolsRaw
      : String(extraToolsRaw).split(',').map((s) => s.trim()).filter(Boolean),
  );
  const studioRoutedSet = new Set([...STUDIO_MULTIMODAL_TOOLS, ...extraStudioTools]);

  let cachedTools = null;
  let cachedToolsAt = 0;

  async function mcpPostJsonRpc(url, apiKey, method, params = {}, { timeoutMs = 60_000, id = 1 } = {}) {
    if (!url) throw new Error('UPSTREAM_URL_NOT_CONFIGURED');
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
      headers['x-api-key'] = apiKey;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: ctrl.signal,
      });
      const rawText = await resp.text();
      if (!resp.ok) {
        const err = new Error(`UPSTREAM_HTTP_${resp.status}: ${rawText.slice(0, 240)}`);
        err.status = resp.status;
        throw err;
      }
      const parsed = parseSseOrJson(rawText, resp.headers.get('content-type') || '');
      if (parsed.error) {
        const err = new Error(parsed.error.message || 'UPSTREAM_RPC_ERROR');
        err.rpcError = parsed.error;
        throw err;
      }
      return parsed.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchUnifiedTools({ forceRefresh = false } = {}) {
    if (!forceRefresh && cachedTools && (Date.now() - cachedToolsAt) < toolsCacheTtlMs) {
      return cachedTools;
    }
    const byName = new Map();
    const n8nRes = await mcpPostJsonRpc(n8nMcpUrl, n8nMcpApiKey, 'tools/list', {}, { timeoutMs: n8nTimeoutMs });
    for (const t of (n8nRes?.tools || [])) {
      if (!t?.name || byName.has(t.name)) continue;
      if (STUDIO_MULTIMODAL_TOOLS.has(t.name)) {
        byName.set(t.name, enhanceMultimodalSchema(t));
      } else {
        byName.set(t.name, t);
      }
    }
    // Optional: merge extraStudioTools from Studio if reachable (never fail tools/list when sleeping!)
    if (extraStudioTools.size > 0 && studioMcpUrl) {
      try {
        const sRes = await mcpPostJsonRpc(studioMcpUrl, studioInspectApiKey, 'tools/list', {}, { timeoutMs: Math.min(8000, studioTimeoutMs) });
        for (const t of (sRes?.tools || [])) {
          if (t?.name && extraStudioTools.has(t.name) && !byName.has(t.name)) {
            byName.set(t.name, t);
          }
        }
      } catch {
        // InstaBox sleeping — silently keep n8n tool catalog online
      }
    }
    cachedTools = [...byName.values()];
    cachedToolsAt = Date.now();
    return cachedTools;
  }

  async function handleRpc(msg) {
    const { id = null, method, params = {} } = msg || {};
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-03-26',
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: 'video-studio-unified-mcp-gateway',
            version: '1.0.0',
          },
        },
      };
    }
    if (method === 'notifications/initialized' || method === 'ping') {
      if (id === null || id === undefined) return null;
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      const tools = await fetchUnifiedTools();
      return { jsonrpc: '2.0', id, result: { tools } };
    }
    if (method === 'tools/call') {
      const toolName = String(params?.name || '');
      if (!toolName) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } };
      }
      if (studioRoutedSet.has(toolName)) {
        const cleanArgs = unwrapToolArgs(params?.arguments || {});
        try {
          const result = await mcpPostJsonRpc(
            studioMcpUrl,
            studioInspectApiKey,
            'tools/call',
            { name: toolName, arguments: cleanArgs },
            { timeoutMs: studioTimeoutMs, id: id ?? 1 },
          );
          // Verbatim passthrough preserves ImageContent, AudioContent, EmbeddedResource, ResourceLink!
          return { jsonrpc: '2.0', id, result };
        } catch (err) {
          if (err.rpcError) return { jsonrpc: '2.0', id, error: err.rpcError };
          return { jsonrpc: '2.0', id, result: studioSuspendedError(err.message) };
        }
      }
      // Route all other tools transparently to n8n MCP
      try {
        const result = await mcpPostJsonRpc(
          n8nMcpUrl,
          n8nMcpApiKey,
          'tools/call',
          { name: toolName, arguments: params?.arguments || {} },
          { timeoutMs: n8nTimeoutMs, id: id ?? 1 },
        );
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        if (err.rpcError) return { jsonrpc: '2.0', id, error: err.rpcError };
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'N8N_UPSTREAM_ERROR', message: err.message } }) }] },
        };
      }
    }
    if (method === 'resources/list' || method === 'resources/templates/list' || method === 'resources/read' || method === 'prompts/list' || method === 'prompts/get') {
      try {
        const result = await mcpPostJsonRpc(studioMcpUrl, studioInspectApiKey, method, params, { timeoutMs: studioTimeoutMs, id: id ?? 1 });
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        if (err.rpcError) return { jsonrpc: '2.0', id, error: err.rpcError };
        return { jsonrpc: '2.0', id, error: { code: -32001, message: 'STUDIO_SUSPENDED_OR_UNREACHABLE: Studio server is sleeping or unreachable. Call wake_server first, then retry.' } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        service: 'unified-mcp-gateway',
        studio_routed_tools: [...studioRoutedSet],
        upstreams: {
          n8n_configured: Boolean(n8nMcpUrl),
          studio_configured: Boolean(studioMcpUrl),
        },
        cached_tool_count: cachedTools ? cachedTools.length : null,
      });
    }
    if (url.pathname !== '/mcp' && url.pathname !== '/') {
      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Use POST /mcp or GET /health' } });
    }
    if (gatewayApiKey) {
      const got = extractCallerKey(req);
      if (!timingSafeEqualStr(got, gatewayApiKey)) {
        return sendJson(res, 401, { error: { code: 'UNAUTHENTICATED', message: 'Invalid or missing gateway token' } });
      }
    }
    if (req.method === 'GET') {
      // Minimal Streamable HTTP GET keepalive check
      return sendJson(res, 200, { ok: true, transport: 'streamable-http', endpoint: '/mcp' });
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } });
    }
    try {
      const body = await readJsonBody(req);
      if (Array.isArray(body)) {
        const out = [];
        for (const item of body) {
          const r = await handleRpc(item);
          if (r !== null) out.push(r);
        }
        return sendJson(res, 200, out);
      }
      const reply = await handleRpc(body);
      if (reply === null) {
        res.writeHead(202);
        return res.end();
      }
      return sendJson(res, 200, reply);
    } catch (err) {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err.message || err) } });
    }
  });

  return { server, handleRpc, fetchUnifiedTools, studioRoutedSet };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const port = Number(process.env.PORT || 8790);
  const host = process.env.HOST || '0.0.0.0';
  const gw = createUnifiedGateway();
  gw.server.listen(port, host, () => {
    console.log(JSON.stringify({ ok: true, service: 'unified-mcp-gateway', listen: `http://${host}:${port}/mcp`, studio_routed_tools: [...gw.studioRoutedSet] }));
  });
}
