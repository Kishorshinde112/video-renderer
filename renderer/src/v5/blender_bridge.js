// Optional Blender 5.3.1 Cycles CPU 3D rendering backend for Video Studio V5.
// Gated strictly behind `allowBlender` (STUDIO_ALLOW_BLENDER=1) so unavailable renderers fail with 503 RENDERER_UNAVAILABLE.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { V5Error } from './errors.js';

const execFileAsync = promisify(execFile);
const BLENDER_BIN = '/data/spikes/blender/blender';
const BLENDER_SCRIPT = path.join(path.dirname(new URL(import.meta.url).pathname), '../../renderer_v5/render_blender.py');

export function checkBlenderAvailability({ allowBlender = false } = {}) {
  const binPresent = fs.existsSync(BLENDER_BIN);
  const scriptPresent = fs.existsSync(BLENDER_SCRIPT);
  return {
    binary_present: binPresent,
    script_present: scriptPresent,
    enabled: Boolean(allowBlender),
    available: Boolean(allowBlender && binPresent && scriptPresent),
    engine: 'CYCLES_CPU',
  };
}

export async function renderScene3DOnBlender({
  scene,
  width = 640,
  height = 360,
  fps = 24,
  durationFrames = null,
  samples = 12,
  libraryDir = '/data/spikes/studio/library',
  workDir,
  allowBlender = false,
}) {
  const status = checkBlenderAvailability({ allowBlender });
  if (!status.available) {
    throw new V5Error(
      'RENDERER_UNAVAILABLE',
      'Blender 3D renderer is unavailable or disabled on this deployment; silent 2D fallback prohibited',
      { details: { blender: status } },
    );
  }
  fs.mkdirSync(workDir, { recursive: true });
  const bundlePath = path.join(workDir, 'blender_bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify({
    scene,
    width,
    height,
    fps,
    duration_frames: durationFrames ?? scene.duration_frames,
    samples,
    library_dir: libraryDir,
    output_dir: workDir,
  }));

  const { stdout } = await execFileAsync(
    BLENDER_BIN,
    ['--background', '--python-exit-code', '1', '--python', BLENDER_SCRIPT, '--', bundlePath],
    { cwd: workDir, maxBuffer: 8 * 1024 * 1024, timeout: 180_000 },
  );
  const lines = stdout.trim().split('\n').filter(Boolean);
  const jsonLine = [...lines].reverse().find((l) => l.trim().startsWith('{"status":'));
  if (!jsonLine) {
    throw new V5Error('RENDER_FAILED', 'Blender exited without structured result payload');
  }
  const result = JSON.parse(jsonLine);
  if (!result.decode_ok || !fs.existsSync(result.mp4)) {
    throw new V5Error('RENDER_FAILED', 'Blender 3D plate failed FFmpeg decode verification');
  }
  return result;
}
