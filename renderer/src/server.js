// Studio service: legacy REST/MCP (v0.1 preserved) + Video Studio V5 API behind STUDIO_V5_ENABLED feature flag.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { Spec, BLOCKS, DEFAULT_VOICE, MOTION_INFO, KITS3D, MATERIALS3D, SHAPES3D, SKY_PRESETS3D, ACTOR_ACTIONS3D } from './spec.js';
import { STYLES } from './styles.js';
import * as jobs from './jobs.js';
import * as assets from './assets.js';
import { createAuthService } from './v5/auth.js';
import { createV5Store } from './v5/store.js';
import { createRenderWorker } from './v5/render_worker.js';
import { createV5Service } from './v5/router.js';

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj, null, 2)); };
const body = (req, max = 2e6) => new Promise((ok, bad) => {
  let n = 0; const c = [];
  req.on('data', (d) => { n += d.length; if (n > max) { bad(new Error('body too large')); req.destroy(); } else c.push(d); });
  req.on('end', () => { try { ok(c.length ? JSON.parse(Buffer.concat(c).toString()) : {}); } catch { bad(new Error('invalid JSON')); } });
});

export function createStudioServer(options = {}) {
  const KEY = options.apiKey ?? process.env.STUDIO_API_KEY ?? '';
  if (KEY.length < 24) throw new Error('STUDIO_API_KEY missing or too short');
  const PUBLIC = (options.publicUrl ?? process.env.PUBLIC_URL ?? '').replace(/\/$/, '');
  const V5_ENABLED = options.v5Enabled ?? (process.env.STUDIO_V5_ENABLED !== '0');
  const dataDir = options.dataDir ?? process.env.STUDIO_DATA_DIR ?? '/data/spikes/studio-v5-staging/staging_data';
  const backend = options.workerBackend ?? process.env.STUDIO_RENDER_BACKEND ?? 'colab';
  const allowRealGpu = options.allowRealGpu ?? (process.env.STUDIO_ALLOW_REAL_GPU === '1');
  const allowBlender = options.allowBlender ?? (process.env.STUDIO_ALLOW_BLENDER === '1');
  const blenderSamples = Number(options.blenderSamples ?? process.env.STUDIO_BLENDER_SAMPLES ?? 12);
  const libraryDir = options.libraryDir || '/data/spikes/studio/library';
  const autoDispatch = options.autoDispatch ?? true;

  const authed = (req) => {
    const got = (req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '').toString();
    const a = Buffer.from(got), b = Buffer.from(KEY);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  let auth = null, store = null, worker = null, v5 = null;
  if (V5_ENABLED) {
    auth = createAuthService({
      apiKey: KEY,
      signingSecret: options.signingSecret,
      callbackSecret: options.callbackSecret,
      approvalIssuerKey: options.approvalIssuerKey,
      principals: options.principals,
      rateLimitMax: options.rateLimitMax,
    });
    store = createV5Store({ dataDir, legacyProjectsDir: options.legacyProjectsDir });
    store.recoverOnStartup();
    worker = createRenderWorker({
      store, dataDir, auth, backend, allowRealGpu, allowBlender, blenderSamples, libraryDir,
      onDispatch: options.onDispatch,
      onTelemetry: options.onTelemetry,
    });
    v5 = createV5Service({
      store, auth, worker, publicBaseUrl: PUBLIC,
      libraryDir: options.libraryDir || '/data/spikes/studio/library',
      cacheDir: path.join(dataDir, 'cache'),
      capabilities: options.capabilities || {},
      autoDispatch,
    });
    worker.setAssetService?.(v5.assetService);
  }

  const catalog = () => ({
    blocks: Object.fromEntries(Object.entries(BLOCKS).map(([k, s]) => [k, { description: s.description, schema: zodToJsonSchema(s) }])),
    styles: Object.fromEntries(Object.entries(STYLES).map(([k, v]) => [k, v.description])),
    kits3d: KITS3D, materials3d: MATERIALS3D, shapes3d: SHAPES3D, skyPresets3d: SKY_PRESETS3D, actorActions3d: ACTOR_ACTIONS3D, motions: MOTION_INFO,
    formats: ['landscape', 'portrait', 'square'], languages: ['en', 'hi', 'mr'], default_voices: DEFAULT_VOICE,
    v5_enabled: V5_ENABLED,
    tips: ['Pick blocks per scene; any topic works.', 'Keep headings short (under ~8 words).', 'One idea per scene, 4-10 s each.'],
  });
  const view = (p) => p && ({
    id: p.id, title: p.spec.title, status: p.status, spec: p.spec,
    renders: Object.fromEntries(Object.entries(p.renders).map(([m, r]) => [m, { ...r, callbackUrl: undefined, urls: (r.files || []).map((f) => `${PUBLIC}/api/projects/${p.id}/files/${f}`) }])),
    updatedAt: p.updatedAt,
  });
  const zerr = (e) => e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`) : [String(e.message || e)];

  function mcp(principal = null, mcpCtx = {}) {
    const instructions = [
      'Video Studio V5 MCP (Colab Tesla T4 GPU-only, no silent CPU fallback, no auto-retry).',
      'START FIRST: call start_here() (or read studio://docs/start) for the routing table & limits. Use V5 tools for custom 2D/motion/3D videos (max 120 scenes, 120 layers/scene, 18,000 frames default). LEGACY catalog tools are template slideshows (max 60 scenes).',
      'FAST WORKFLOW: call get_timeline_schema({ section: "index" | "layer:<type>" | "audio" | "camera" | "post_grade" }) and get_recipes() instead of dumping the full 500 KB schema. Put bare Studio library filenames directly in asset_src (auto-registered on first use). Validate with validate_timeline() and fix every warning.fix_hint. Check 2D scenes in ~1-3s with render_still_v5 BEFORE dispatching a GPU preview.',
      'LARGE TIMELINES: upload .json via POST /api/assets?name= (2 MB prod / 5 MB staging) or register_asset(kind=timeline_json, up to 15 MB), then create_project_v5_from_asset({ timeline_asset }). Build/edit chunks with append_scenes_v5 & replace_scene_v5 (compact responses by default; verbose=true for full spec). Join chapters with concat_renders_v5.',
      'AUDIO: keep music volume <= 0.12 (0.08-0.10 recommended) whenever voiceover is present; auto-ducking is ON by default.',
      'APPROVALS, FINALS & SAFETY: owner identity can apply edits, rollback, resume, and run full-timeline previews directly; if APPROVAL_REQUIRED occurs, call request_approval for a one-click link. mode="final" (1080p, T4) is allowed ONLY on explicit owner request. render_business_reel triggers PUBLIC POSTING — call ONLY when explicitly requested by the owner. Never send Telegram messages unless asked.',
    ].join(' ');
    const s = new McpServer({ name: 'video-studio', version: V5_ENABLED ? '5.1.0-staging' : '0.1.0' }, { instructions });
    const out = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o, null, 2) }] });
    const fail = (e) => ({ isError: true, content: [{ type: 'text', text: zerr(e).join('\n') }] });
    const inspectOnly = Boolean(auth && principal && auth.isInspectOnly?.(principal));
    if (!inspectOnly) {
      s.tool('studio_catalog', 'LEGACY (Catalog): List the blocks (with field schemas), styles, formats and languages.', {}, async () => out(catalog()));
      s.tool('create_project', 'LEGACY (Catalog): Create a legacy video project from a spec.', { spec: Spec }, async ({ spec }) => { try { return out(view(jobs.create(spec))); } catch (e) { return fail(e); } });
      s.tool('update_scene', 'LEGACY (Catalog): Change fields of one legacy scene (0-based index).', { id: z.string(), index: z.number().int().min(0), patch: z.record(z.any()) },
      async ({ id, index, patch }) => { try { const p = jobs.updateScene(id, index, patch); return p ? out(view(p)) : fail(new Error('project not found')); } catch (e) { return fail(e); } });
      s.tool('replace_spec', 'LEGACY (Catalog): Replace the whole legacy spec.', { id: z.string(), spec: Spec },
      async ({ id, spec }) => { try { const p = jobs.replaceSpec(id, spec); return p ? out(view(p)) : fail(new Error('project not found')); } catch (e) { return fail(e); } });
      s.tool('render', 'LEGACY (Catalog): Start a legacy render.', { id: z.string(), mode: z.enum(['preview', 'final']), callback_url: z.string().url().optional() },
      async ({ id, mode, callback_url }) => { const p = jobs.enqueue(id, mode, callback_url); return p ? out(view(p)) : fail(new Error('project not found')); });
      s.tool('get_project', 'LEGACY (Catalog): Get legacy project status and URLs.', { id: z.string() },
      async ({ id }) => { const p = jobs.load(id); return p ? out(view(p)) : fail(new Error('project not found')); });
      s.tool('list_projects', 'LEGACY (Catalog): List legacy projects.', {}, async () => out(jobs.list()));
      s.tool('upload_asset', 'LEGACY (Catalog): Upload an asset as base64.', { name: z.string(), data_base64: z.string() },
      async ({ name, data_base64 }) => { try { return out(assets.fromBase64(name, data_base64)); } catch (e) { return fail(e); } });
      s.tool('import_asset', 'LEGACY (Catalog): Import an asset from a public URL.', { url: z.string().url(), name: z.string().optional() },
      async ({ url, name }) => { try { return out(await assets.fromUrl(url, name)); } catch (e) { return fail(e); } });
      s.tool('list_assets', 'LEGACY (Catalog): List assets in the library.', {}, async () => out(assets.list()));
    }
    if (v5 && principal) {
      v5.registerMcpTools(s, principal, mcpCtx);
      v5.registerMcpResources?.(s, principal);
      v5.registerMcpPrompts?.(s);
    }
    return s;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'), p = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (p === '/health') return send(res, 200, { ok: true, v5_enabled: V5_ENABLED });
      // Delegate /v1/* routes to V5 router when enabled
      if (V5_ENABLED && v5 && p.startsWith('/v1/')) {
        const handled = await v5.handleHttp(req, res, p);
        if (handled) return;
      }
      if (!authed(req) && !(V5_ENABLED && auth)) return send(res, 401, { error: 'missing or wrong API key' });
      let principal = null;
      if (V5_ENABLED && auth) {
        try { principal = auth.authenticateRequest(req); } catch { return send(res, 401, { error: 'missing or wrong API key' }); }
      }
      if (p === '/mcp') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only (stateless MCP)' });
        const mcpCtx = {
          clientProfileHeader: req.headers['x-mcp-client-profile'] || null,
          userAgent: req.headers['user-agent'] || '',
        };
        const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        const s = mcp(principal, mcpCtx);
        res.on('close', () => { t.close(); s.close(); });
        await s.connect(t);
        return await t.handleRequest(req, res, await body(req, 45e6));
      }
      if (p.startsWith('/api/') && auth && principal && auth.isInspectOnly?.(principal)) {
        return send(res, 403, { error: { code: 'FORBIDDEN', message: 'Inspection-only credential cannot access legacy /api routes' } });
      }
      let m;
      if (p === '/api/catalog' && req.method === 'GET') return send(res, 200, catalog());
      if (p === '/api/assets' && req.method === 'GET') return send(res, 200, assets.list());
      if (p === '/api/assets' && req.method === 'POST') {
        try { return send(res, 201, await assets.fromRequest(req, url.searchParams.get('name'))); } catch (e) { return send(res, 400, { errors: zerr(e) }); }
      }
      if (p === '/api/assets/import' && req.method === 'POST') {
        const b = await body(req); try { return send(res, 201, await assets.fromUrl(b.url, b.name)); } catch (e) { return send(res, 400, { errors: zerr(e) }); }
      }
      if ((m = p.match(/^\/api\/assets\/([^/]+)$/)) && req.method === 'DELETE') {
        try { return assets.remove(decodeURIComponent(m[1])) ? send(res, 200, { deleted: true }) : send(res, 404, { error: 'not found' }); } catch (e) { return send(res, 400, { errors: zerr(e) }); }
      }
      if (p === '/api/projects' && req.method === 'GET') return send(res, 200, jobs.list());
      if (p === '/api/projects' && req.method === 'POST') { const b = await body(req); try { return send(res, 201, view(jobs.create(b.spec ?? b))); } catch (e) { return send(res, 400, { errors: zerr(e) }); } }
      if ((m = p.match(/^\/api\/projects\/([a-z0-9]{12})$/))) {
        if (req.method === 'GET') { const x = jobs.load(m[1]); return x ? send(res, 200, view(x)) : send(res, 404, { error: 'not found' }); }
        if (req.method === 'PUT') { const b = await body(req); try { const x = jobs.replaceSpec(m[1], b.spec ?? b); return x ? send(res, 200, view(x)) : send(res, 404, { error: 'not found' }); } catch (e) { return send(res, 400, { errors: zerr(e) }); } }
      }
      if ((m = p.match(/^\/api\/projects\/([a-z0-9]{12})\/scenes\/(\d+)$/)) && req.method === 'PATCH') {
        const b = await body(req); try { const x = jobs.updateScene(m[1], +m[2], b); return x ? send(res, 200, view(x)) : send(res, 404, { error: 'not found' }); } catch (e) { return send(res, 400, { errors: zerr(e) }); }
      }
      if ((m = p.match(/^\/api\/projects\/([a-z0-9]{12})\/render$/)) && req.method === 'POST') {
        const b = await body(req), mode = b.mode === 'final' ? 'final' : 'preview';
        const x = jobs.enqueue(m[1], mode, b.callback_url); return x ? send(res, 202, view(x)) : send(res, 404, { error: 'not found' });
      }
      if ((m = p.match(/^\/api\/projects\/([a-z0-9]{12})\/files\/([a-z-]+\.(mp4|jpg))$/)) && req.method === 'GET') {
        const x = jobs.load(m[1]); const f = x && path.join(x.dir, 'out', m[2]);
        if (!f || !fs.existsSync(f)) return send(res, 404, { error: 'not found' });
        res.writeHead(200, { 'content-type': m[3] === 'mp4' ? 'video/mp4' : 'image/jpeg', 'content-length': fs.statSync(f).size, 'content-disposition': `inline; filename="${m[1]}-${m[2]}"` });
        return fs.createReadStream(f).pipe(res);
      }
      return send(res, 404, { error: 'unknown route' });
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: String(e.message || e) });
    }
  });

  return { server, auth, store, worker, v5, close: () => new Promise((resolve) => server.close(() => { store?.close(); resolve(); })) };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const PORT = +(process.env.PORT || 8788);
  const inst = createStudioServer();
  inst.server.listen(PORT, '127.0.0.1', () => console.log(`studio v5 listening on 127.0.0.1:${PORT}`));
}
