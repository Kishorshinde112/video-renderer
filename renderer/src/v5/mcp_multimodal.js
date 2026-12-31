// Client-profile capability negotiation, native MCP multimodal content assembly,
// aggregate response-size budget enforcement, and owner-scoped resource URI helpers.

export const DEFAULT_SERVER_MAX_RESPONSE_BYTES = 12 * 1024 * 1024; // 12 MiB hard ceiling
export const DEFAULT_MAX_RESOURCE_BYTES = 25 * 1024 * 1024; // 25 MiB resources/read cap
export const DEFAULT_MAX_EMBEDDED_VIDEO_BYTES = 4 * 1024 * 1024; // 4 MiB raw clip cap

export const CLIENT_PROFILES = {
  gemini: {
    name: 'gemini',
    image: true,
    audio: true,
    embeddedVideo: true,
    resourceLink: true,
    maxResponseBytes: 10 * 1024 * 1024,
    maxEmbeddedVideoBytes: DEFAULT_MAX_EMBEDDED_VIDEO_BYTES,
    autoFallbackBundle: false,
  },
  raw_mcp: {
    name: 'raw_mcp',
    image: true,
    audio: true,
    embeddedVideo: true,
    resourceLink: true,
    maxResponseBytes: DEFAULT_SERVER_MAX_RESPONSE_BYTES,
    maxEmbeddedVideoBytes: DEFAULT_MAX_EMBEDDED_VIDEO_BYTES,
    autoFallbackBundle: false,
  },
  claude: {
    name: 'claude',
    image: true,
    audio: false,
    embeddedVideo: false,
    resourceLink: true,
    maxResponseBytes: 6 * 1024 * 1024,
    maxEmbeddedVideoBytes: 0,
    autoFallbackBundle: true,
  },
  chatgpt: {
    name: 'chatgpt',
    image: true,
    audio: false,
    embeddedVideo: false,
    resourceLink: true,
    maxResponseBytes: 2 * 1024 * 1024,
    maxEmbeddedVideoBytes: 0,
    autoFallbackBundle: true,
  },
  links_only: {
    name: 'links_only',
    image: false,
    audio: false,
    embeddedVideo: false,
    resourceLink: true,
    maxResponseBytes: 512 * 1024,
    maxEmbeddedVideoBytes: 0,
    autoFallbackBundle: false,
  },
};

export function jobVideoUri(jobId) {
  return `studio://jobs/${encodeURIComponent(String(jobId))}/video`;
}

export function jobArtifactUri(jobId, artifactId) {
  return `studio://jobs/${encodeURIComponent(String(jobId))}/artifacts/${encodeURIComponent(String(artifactId))}`;
}

export function getServerMaxResponseBytes() {
  const envVal = Number(process.env.STUDIO_MCP_MAX_RESPONSE_BYTES);
  if (Number.isFinite(envVal) && envVal >= 65536) {
    return Math.min(DEFAULT_SERVER_MAX_RESPONSE_BYTES, Math.floor(envVal));
  }
  return DEFAULT_SERVER_MAX_RESPONSE_BYTES;
}

export function getServerMaxResourceBytes() {
  const envVal = Number(process.env.STUDIO_MCP_MAX_RESOURCE_BYTES);
  if (Number.isFinite(envVal) && envVal >= 65536) {
    return Math.min(50 * 1024 * 1024, Math.floor(envVal));
  }
  return DEFAULT_MAX_RESOURCE_BYTES;
}

export function resolveClientProfile(requested = 'auto', mcpCtx = {}) {
  const normReq = String(requested || 'auto').trim().toLowerCase();
  if (normReq && normReq !== 'auto' && CLIENT_PROFILES[normReq]) {
    return { ...CLIENT_PROFILES[normReq], detection_source: 'tool_argument' };
  }
  const hdr = String(mcpCtx.clientProfileHeader || '').trim().toLowerCase();
  if (hdr && hdr !== 'auto' && CLIENT_PROFILES[hdr]) {
    return { ...CLIENT_PROFILES[hdr], detection_source: 'header' };
  }
  const hint = `${mcpCtx.clientName || ''} ${mcpCtx.userAgent || ''}`.toLowerCase();
  if (/(gemini|antigravity|google-adk|\badk\b)/.test(hint)) {
    return { ...CLIENT_PROFILES.gemini, detection_source: 'client_hint' };
  }
  if (/(chatgpt|openai)/.test(hint)) {
    return { ...CLIENT_PROFILES.chatgpt, detection_source: 'client_hint' };
  }
  if (/(claude|anthropic)/.test(hint)) {
    return { ...CLIENT_PROFILES.claude, detection_source: 'client_hint' };
  }
  // Safe default: visual ImageContent + fallback bundle, no AudioContent / raw video blobs
  // that crash text+image-only clients.
  return { ...CLIENT_PROFILES.claude, name: 'claude', detection_source: 'safe_default' };
}

export function resolveMaxBytes(profileCaps, requestedMaxBytes = null) {
  const ceiling = getServerMaxResponseBytes();
  const profileCap = Math.min(ceiling, profileCaps?.maxResponseBytes || ceiling);
  if (requestedMaxBytes === undefined || requestedMaxBytes === null) return profileCap;
  const reqNum = Number(requestedMaxBytes);
  if (!Number.isFinite(reqNum) || reqNum <= 0) return profileCap;
  return Math.max(65536, Math.min(ceiling, Math.floor(reqNum)));
}

export function encodedBytes(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

/**
 * Assemble a native MCP tool result `{ content }` strictly bounded by `maxBytes`.
 *
 * mediaBlocks: Array<{
 *   label: string,
 *   kind: 'image' | 'audio' | 'embedded_video',
 *   rawBytes?: number,
 *   mime_type: string,
 *   resource_uri?: string | null,
 *   block: object, // MCP ImageContent | AudioContent | EmbeddedResource
 * }>
 * resourceLinks: Array<object> // MCP ResourceLink blocks
 */
export function assembleMultimodalResponse({
  payload,
  mediaBlocks = [],
  resourceLinks = [],
  profileCaps,
  maxBytes,
}) {
  const effectiveMax = resolveMaxBytes(profileCaps, maxBytes);
  const includedMedia = [];
  const omittedBlocks = [];
  const includedCounts = { image: 0, audio: 0, embedded_video: 0 };

  const linkBytes = resourceLinks.reduce((acc, rl) => acc + encodedBytes(rl), 0);

  const buildPayloadWithMeta = (usedBytes, truncated, directCount) => {
    const out = {
      ...payload,
      multimodal_delivery: {
        client_profile: profileCaps.name,
        detection_source: profileCaps.detection_source || 'safe_default',
        direct_media_blocks: directCount,
        included_counts: { ...includedCounts },
        resource_links_count: resourceLinks.length,
        capabilities_applied: {
          image: Boolean(profileCaps.image),
          audio: Boolean(profileCaps.audio),
          embedded_video: Boolean(profileCaps.embeddedVideo),
          resource_link: Boolean(profileCaps.resourceLink),
          auto_fallback_bundle: Boolean(profileCaps.autoFallbackBundle),
        },
        response_budget: {
          max_bytes: effectiveMax,
          used_bytes: usedBytes,
          truncated,
          omitted_blocks: omittedBlocks,
        },
      },
    };
    return out;
  };

  // Reserve space for the text wrapper (including worst-case metadata growth as omitted items append)
  let basePayload = buildPayloadWithMeta(0, false, 0);
  let runningBytes = encodedBytes({ type: 'text', text: JSON.stringify(basePayload, null, 2) }) + linkBytes + 128;

  for (const item of mediaBlocks) {
    const supported =
      (item.kind === 'image' && profileCaps.image) ||
      (item.kind === 'audio' && profileCaps.audio) ||
      (item.kind === 'embedded_video' && profileCaps.embeddedVideo);

    if (!supported) {
      omittedBlocks.push({
        label: item.label,
        kind: item.kind,
        mime_type: item.mime_type,
        raw_bytes: item.rawBytes ?? null,
        reason: `unsupported_by_client_profile:${profileCaps.name}`,
        resource_uri: item.resource_uri || null,
      });
      continue;
    }

    if (item.kind === 'embedded_video' && profileCaps.maxEmbeddedVideoBytes > 0 && (item.rawBytes || 0) > profileCaps.maxEmbeddedVideoBytes) {
      omittedBlocks.push({
        label: item.label,
        kind: item.kind,
        mime_type: item.mime_type,
        raw_bytes: item.rawBytes ?? null,
        reason: `exceeds_embedded_video_cap:${profileCaps.maxEmbeddedVideoBytes}`,
        resource_uri: item.resource_uri || null,
      });
      continue;
    }

    const blockBytes = encodedBytes(item.block);
    // Reserve ~260 bytes headroom per potential omission entry
    const overheadMargin = 512;
    if (runningBytes + blockBytes + overheadMargin > effectiveMax) {
      omittedBlocks.push({
        label: item.label,
        kind: item.kind,
        mime_type: item.mime_type,
        raw_bytes: item.rawBytes ?? null,
        encoded_bytes: blockBytes,
        reason: 'response_budget_exceeded',
        resource_uri: item.resource_uri || null,
      });
      continue;
    }

    includedMedia.push(item);
    includedCounts[item.kind] = (includedCounts[item.kind] || 0) + 1;
    runningBytes += blockBytes;
  }

  // Final verification loop: pop lowest-priority included media if exact serialized result exceeds effectiveMax
  const finalize = () => {
    const truncated = omittedBlocks.some((o) => o.reason === 'response_budget_exceeded' || String(o.reason).startsWith('exceeds_embedded_video_cap'));
    const textObj = { type: 'text', text: JSON.stringify(buildPayloadWithMeta(0, truncated, includedMedia.length), null, 2) };
    const content = [textObj, ...includedMedia.map((m) => m.block), ...resourceLinks];
    const used = encodedBytes({ content });
    const finalPayload = buildPayloadWithMeta(used, truncated, includedMedia.length);
    content[0] = { type: 'text', text: JSON.stringify(finalPayload, null, 2) };
    return { content, usedBytes: encodedBytes({ content }), finalPayload };
  };

  let res = finalize();
  while (res.usedBytes > effectiveMax && includedMedia.length > 0) {
    const popped = includedMedia.pop();
    includedCounts[popped.kind] = Math.max(0, (includedCounts[popped.kind] || 1) - 1);
    omittedBlocks.push({
      label: popped.label,
      kind: popped.kind,
      mime_type: popped.mime_type,
      raw_bytes: popped.rawBytes ?? null,
      reason: 'response_budget_exceeded',
      resource_uri: popped.resource_uri || null,
    });
    res = finalize();
  }

  // One more pass so used_bytes reflects the final serialized byte length accurately
  const truncated = omittedBlocks.some((o) => o.reason === 'response_budget_exceeded' || String(o.reason).startsWith('exceeds_embedded_video_cap'));
  const finalObj = buildPayloadWithMeta(res.usedBytes, truncated, includedMedia.length);
  res.content[0] = { type: 'text', text: JSON.stringify(finalObj, null, 2) };
  return { content: res.content };
}

export function computeSceneTransitionFrames(snapshot, maxFrameIdx, maxBoundaries = 2) {
  const scenes = Array.isArray(snapshot?.scenes) ? snapshot.scenes : [];
  if (!scenes.length || maxFrameIdx <= 0) return [];
  const boundaries = [];
  let cursor = 0;
  for (let i = 0; i < scenes.length - 1; i++) {
    const dur = Math.max(0, Number(scenes[i]?.duration_frames || 0));
    cursor += dur;
    if (cursor > 0 && cursor < maxFrameIdx) {
      boundaries.push(cursor);
    }
  }
  if (!boundaries.length) {
    return [Math.floor(maxFrameIdx / 2)];
  }
  if (boundaries.length <= maxBoundaries) return boundaries;
  // Spread picks across the video
  const picks = [];
  for (let i = 0; i < maxBoundaries; i++) {
    const idx = Math.floor(((i + 0.5) * boundaries.length) / maxBoundaries);
    const val = boundaries[Math.min(boundaries.length - 1, idx)];
    if (!picks.includes(val)) picks.push(val);
  }
  return picks;
}
