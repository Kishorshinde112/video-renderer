#!/usr/bin/env python3
"""ModernGL GLSL GPU Compositor v3, Detailed NVENC Probe & Portable Path Helpers for Video Studio V5.

Phase 8 Performance Architecture (`ping_pong_fbo_sprite_atlas_v3`):
- GPU Gradient Shader (`draw_gradient_gpu`): linear (any angle) & radial gradients (up to 12 stops)
  with ZERO CPU rasterization and ZERO PCIe upload bytes!
- GPU Tight-Sprite Transform + Analytical Shutter Motion Blur + Mask + 7-Mode Blend Shader
  (`composite_sprite_gpu`): uploads tight `(sw, sh)` appearance-only textures once and animates
  position, scale, pivot, rotation, opacity, directional motion blur, and GPU alpha mask strictly
  in VRAM! Eliminates full-screen 8.3 MB RGBA uploads for pills, cards, headlines & shapes.
- GPU Drop Shadow & Outer Glow (`draw_sprite_shadow_gpu` / `draw_sprite_glow_gpu`): renders tinted
  alpha silhouette directly into blur FBO and runs separable 9-tap GPU Gaussian blur (0 CPU blur!).
- Preserves v2 persistent ping-pong FBOs, single RGB24 frame readback, GPU frosted glass SDF shader,
  and detailed `detect_nvenc_support` (256x256 + 1920x1080 probes + `libnvidia-encode` + device nodes).
"""
from __future__ import annotations

import ctypes.util
import glob
import math
import os
import re
import shutil
import subprocess
from collections import OrderedDict
from pathlib import Path
from typing import Any

import numpy as np

try:
    from PIL import Image
except Exception:  # pragma: no cover
    Image = None  # type: ignore

SOFTWARE_RENDERER_RE = re.compile(r"llvmpipe|softpipe|swiftshader|software|mesa\s+offscreen", re.I)
HARDWARE_VENDOR_RE = re.compile(r"nvidia|tesla|amd|ati\b|intel|apple", re.I)

BLEND_MODE_IDS = {
    "normal": 0,
    "multiply": 1,
    "screen": 2,
    "overlay": 3,
    "add": 4,
    "darken": 5,
    "lighten": 6,
}

QUAD_VERT_SHADER = """
#version 330
in vec2 in_pos;
in vec2 in_uv;
out vec2 v_uv;
void main() {
    v_uv = in_uv;
    gl_Position = vec4(in_pos, 0.0, 1.0);
}
"""

BLIT_FRAG_SHADER = """
#version 330
uniform sampler2D u_tex;
in vec2 v_uv;
out vec4 fragColor;
void main() {
    fragColor = vec4(texture(u_tex, v_uv).rgb, 1.0);
}
"""

GRADIENT_FRAG_SHADER = """
#version 330
uniform sampler2D u_dst;
uniform int u_mode;
uniform vec4 u_rect; // normalized (x0, y0, x1, y1) in [0..1] top-left UV space
uniform int u_kind;  // 0 = linear, 1 = radial
uniform float u_angle_rad;
uniform int u_stop_count;
uniform vec4 u_stop_colors[12];
uniform float u_stop_pos[12];
uniform float u_opacity;
uniform vec2 u_res;
in vec2 v_uv;
out vec4 fragColor;

vec3 blend_rgb_grad(vec3 d, vec3 s, int m) {
    if (m == 1) return d * s;
    if (m == 2) return 1.0 - (1.0 - d) * (1.0 - s);
    if (m == 3) {
        return vec3(
            d.r < 0.5 ? 2.0 * d.r * s.r : 1.0 - 2.0 * (1.0 - d.r) * (1.0 - s.r),
            d.g < 0.5 ? 2.0 * d.g * s.g : 1.0 - 2.0 * (1.0 - d.g) * (1.0 - s.g),
            d.b < 0.5 ? 2.0 * d.b * s.b : 1.0 - 2.0 * (1.0 - d.b) * (1.0 - s.b)
        );
    }
    if (m == 4) return min(vec3(1.0), d + s);
    if (m == 5) return min(d, s);
    if (m == 6) return max(d, s);
    return s;
}

void main() {
    vec4 dst = texture(u_dst, v_uv);
    if (v_uv.x < u_rect.x || v_uv.x > u_rect.z || v_uv.y < u_rect.y || v_uv.y > u_rect.w) {
        fragColor = dst;
        return;
    }
    vec2 rsize = max(u_rect.zw - u_rect.xy, vec2(1e-5));
    vec2 luv = (v_uv - u_rect.xy) / rsize;
    float t = 0.0;
    if (u_kind == 1) {
        vec2 eff = u_res * rsize;
        vec2 c = (luv - vec2(0.5, 0.42)) / vec2(0.55, 0.55);
        t = clamp(length(c), 0.0, 1.0);
        if (eff.x < 0.0) t = 0.0; // silence unused
    } else {
        vec2 dir = vec2(cos(u_angle_rad), sin(u_angle_rad));
        float raw = dot(luv, dir);
        float c0 = dot(vec2(0.0, 0.0), dir);
        float c1 = dot(vec2(1.0, 0.0), dir);
        float c2 = dot(vec2(0.0, 1.0), dir);
        float c3 = dot(vec2(1.0, 1.0), dir);
        float lo = min(min(c0, c1), min(c2, c3));
        float hi = max(max(c0, c1), max(c2, c3));
        t = clamp((raw - lo) / max(hi - lo, 1e-5), 0.0, 1.0);
    }
    vec4 col = u_stop_colors[0];
    int n = max(2, min(12, u_stop_count));
    for (int i = 0; i < 11; i++) {
        if (i >= n - 1) break;
        float p0 = u_stop_pos[i];
        float p1 = u_stop_pos[i + 1];
        if (t >= p0 && t <= p1) {
            float u = (t - p0) / max(p1 - p0, 1e-5);
            col = mix(u_stop_colors[i], u_stop_colors[i + 1], u);
            break;
        }
        if (t > p1) {
            col = u_stop_colors[i + 1];
        }
    }
    float sa = clamp(col.a * u_opacity, 0.0, 1.0);
    if (sa <= 0.0001) {
        fragColor = dst;
        return;
    }
    vec3 mixed = blend_rgb_grad(dst.rgb, col.rgb, u_mode);
    float out_a = sa + dst.a * (1.0 - sa);
    vec3 out_rgb = (mixed * sa + dst.rgb * dst.a * (1.0 - sa)) / max(out_a, 1e-5);
    fragColor = vec4(clamp(out_rgb, 0.0, 1.0), clamp(out_a, 0.0, 1.0));
}
"""

COMPOSITE_FRAG_SHADER = """
#version 330
uniform sampler2D u_dst;
uniform sampler2D u_src;
uniform int u_mode;
uniform float u_opacity;
in vec2 v_uv;
out vec4 fragColor;

vec3 blend_rgb(vec3 d, vec3 s, int m) {
    if (m == 1) return d * s;
    if (m == 2) return 1.0 - (1.0 - d) * (1.0 - s);
    if (m == 3) {
        return vec3(
            d.r < 0.5 ? 2.0 * d.r * s.r : 1.0 - 2.0 * (1.0 - d.r) * (1.0 - s.r),
            d.g < 0.5 ? 2.0 * d.g * s.g : 1.0 - 2.0 * (1.0 - d.g) * (1.0 - s.g),
            d.b < 0.5 ? 2.0 * d.b * s.b : 1.0 - 2.0 * (1.0 - d.b) * (1.0 - s.b)
        );
    }
    if (m == 4) return min(vec3(1.0), d + s);
    if (m == 5) return min(d, s);
    if (m == 6) return max(d, s);
    return s;
}

void main() {
    vec4 dst = texture(u_dst, v_uv);
    vec4 src = texture(u_src, v_uv);
    float sa = clamp(src.a * u_opacity, 0.0, 1.0);
    if (sa <= 0.0001) {
        fragColor = dst;
        return;
    }
    vec3 mixed = blend_rgb(dst.rgb, src.rgb, u_mode);
    float out_a = sa + dst.a * (1.0 - sa);
    vec3 out_rgb = (mixed * sa + dst.rgb * dst.a * (1.0 - sa)) / max(out_a, 1e-5);
    fragColor = vec4(clamp(out_rgb, 0.0, 1.0), clamp(out_a, 0.0, 1.0));
}
"""

SPRITE_COMPOSITE_FRAG_SHADER = """
#version 330
uniform sampler2D u_dst;
uniform sampler2D u_sprite;
uniform sampler2D u_mask;
uniform int u_use_mask;
uniform vec2 u_res;
uniform vec2 u_sprite_size;
uniform vec2 u_dst_pos;     // top-left destination position in pixels
uniform vec2 u_scale;       // (sx, sy)
uniform vec2 u_pivot;       // pivot offset in unscaled sprite pixels
uniform float u_rot_rad;    // clockwise degrees converted to radians
uniform vec2 u_rot_xy;      // (rx_rad, ry_rad) 3D perspective tilt
uniform float u_persp_px;   // perspective camera distance in pixels
uniform float u_sheen_pos;       // 0..1 diagonal specular light sweep position
uniform float u_sheen_width;     // beam width in normalized sprite space
uniform float u_sheen_intensity; // 0 => disabled
uniform float u_sheen_angle_rad; // sweep angle
uniform vec3 u_sheen_col;
uniform vec2 u_vel_px;      // shutter velocity vector in pixels (vx, vy)
uniform int u_mb_samples;   // 1..9 analytical motion blur samples
uniform int u_mode;
uniform float u_opacity;
uniform int u_tint_only;    // 1 => render solid u_tint_col masked by sprite alpha (for shadow/glow)
uniform vec4 u_tint_col;
in vec2 v_uv;
out vec4 fragColor;

vec3 blend_rgb(vec3 d, vec3 s, int m) {
    if (m == 1) return d * s;
    if (m == 2) return 1.0 - (1.0 - d) * (1.0 - s);
    if (m == 3) {
        return vec3(
            d.r < 0.5 ? 2.0 * d.r * s.r : 1.0 - 2.0 * (1.0 - d.r) * (1.0 - s.r),
            d.g < 0.5 ? 2.0 * d.g * s.g : 1.0 - 2.0 * (1.0 - d.g) * (1.0 - s.g),
            d.b < 0.5 ? 2.0 * d.b * s.b : 1.0 - 2.0 * (1.0 - d.b) * (1.0 - s.b)
        );
    }
    if (m == 4) return min(vec3(1.0), d + s);
    if (m == 5) return min(d, s);
    if (m == 6) return max(d, s);
    return s;
}

vec2 sprite_uv_at(vec2 px) {
    vec2 p_rel = px - (u_dst_pos + u_pivot);
    float ca = cos(-u_rot_rad);
    float sa = sin(-u_rot_rad);
    vec2 p_rot = vec2(p_rel.x * ca - p_rel.y * sa, p_rel.x * sa + p_rel.y * ca);
    if (abs(u_rot_xy.x) > 1e-4 || abs(u_rot_xy.y) > 1e-4) {
        float d = max(200.0, u_persp_px);
        // Ray-plane intersection for plane rotated by (rx, ry) around pivot (z=0)
        float cx = cos(u_rot_xy.x), sx_r = sin(u_rot_xy.x);
        float cy = cos(u_rot_xy.y), sy_r = sin(u_rot_xy.y);
        // Normal of rotated plane (0,0,1) -> Ry * Rx * (0,0,1)
        vec3 nrm = normalize(vec3(sy_r * cx, -sx_r, cy * cx));
        vec3 r0 = vec3(0.0, 0.0, -d);
        vec3 rd = normalize(vec3(p_rot.x, p_rot.y, d));
        float denom = dot(rd, nrm);
        if (abs(denom) < 1e-4) return vec2(-1.0);
        float t_hit = dot(-r0, nrm) / denom;
        if (t_hit <= 0.0) return vec2(-1.0);
        vec3 hit = r0 + rd * t_hit;
        // Inverse rotate hit back into local plane space: Rx(-rx) * Ry(-ry) * hit
        vec3 h1 = vec3(hit.x * cy - hit.z * sy_r, hit.y, hit.x * sy_r + hit.z * cy);
        vec3 h2 = vec3(h1.x, h1.y * cx + h1.z * sx_r, -h1.y * sx_r + h1.z * cx);
        p_rot = h2.xy;
    }
    vec2 local = p_rot / max(abs(u_scale), vec2(1e-4)) + u_pivot;
    return local / max(u_sprite_size, vec2(1.0));
}

vec4 sample_sprite_at(vec2 px) {
    vec2 suv = sprite_uv_at(px);
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) {
        return vec4(0.0);
    }
    vec4 c = texture(u_sprite, suv);
    if (u_sheen_intensity > 0.001 && u_tint_only == 0 && c.a > 0.02) {
        vec2 sc = suv - 0.5;
        vec2 dir = vec2(cos(u_sheen_angle_rad), sin(u_sheen_angle_rad));
        float proj = dot(sc, dir) + 0.5;
        float w = max(0.02, u_sheen_width);
        float band = exp(-pow((proj - u_sheen_pos) / w, 2.0) * 3.0);
        c.rgb = clamp(c.rgb + u_sheen_col * (band * u_sheen_intensity), 0.0, 1.0);
    }
    return c;
}

void main() {
    vec4 dst = texture(u_dst, v_uv);
    vec2 px = v_uv * u_res;
    int n = max(1, min(9, u_mb_samples));
    vec4 src = vec4(0.0);
    if (n <= 1 || length(u_vel_px) < 0.25) {
        src = sample_sprite_at(px);
    } else {
        for (int i = 0; i < 9; i++) {
            if (i >= n) break;
            float t = (float(i) / float(n - 1)) - 0.5;
            src += sample_sprite_at(px - u_vel_px * t);
        }
        src /= float(n);
    }
    if (u_tint_only == 1) {
        src = vec4(u_tint_col.rgb, src.a * u_tint_col.a);
    }
    float sa = clamp(src.a * u_opacity, 0.0, 1.0);
    if (u_use_mask == 1 && sa > 0.0001) {
        sa *= texture(u_mask, v_uv).a;
    }
    if (sa <= 0.0001) {
        fragColor = dst;
        return;
    }
    vec3 mixed = blend_rgb(dst.rgb, src.rgb, u_mode);
    float out_a = sa + dst.a * (1.0 - sa);
    vec3 out_rgb = (mixed * sa + dst.rgb * dst.a * (1.0 - sa)) / max(out_a, 1e-5);
    fragColor = vec4(clamp(out_rgb, 0.0, 1.0), clamp(out_a, 0.0, 1.0));
}
"""


DISTORTION_FRAG_SHADER = """
#version 330
uniform sampler2D u_tex;
uniform vec2 u_res;
uniform int u_mode;
uniform float u_amp_px;
uniform float u_freq;
uniform float u_time;
uniform vec2 u_center;
uniform float u_chroma_px;
in vec2 v_uv;
out vec4 fragColor;

void main() {
    vec2 px = v_uv * u_res;
    vec2 suv = v_uv;
    if (u_mode == 1) {
        // wave
        suv.x += sin(v_uv.y * u_freq * 6.283185 + u_time) * (u_amp_px / max(1.0, u_res.x));
        suv.y += cos(v_uv.x * u_freq * 4.4 + u_time * 0.8) * (u_amp_px * 0.35 / max(1.0, u_res.y));
    } else if (u_mode == 2) {
        // ripple
        vec2 c = u_center * u_res;
        vec2 d = px - c;
        float r = length(d) + 1e-4;
        float w = sin((r / max(1.0, min(u_res.x, u_res.y))) * u_freq * 6.283185 - u_time * 1.8)
                  * u_amp_px * exp(-r / (max(u_res.x, u_res.y) * 0.9));
        suv = (px + (d / r) * w) / u_res;
    } else if (u_mode == 3) {
        // turbulence
        suv.x += (sin(v_uv.y * u_freq * 9.1 + u_time) + cos(v_uv.x * u_freq * 5.7 - u_time * 1.1)) * (u_amp_px * 0.5 / max(1.0, u_res.x));
        suv.y += (cos(v_uv.x * u_freq * 8.3 + u_time * 0.9) + sin(v_uv.y * u_freq * 6.2 + u_time * 1.3)) * (u_amp_px * 0.5 / max(1.0, u_res.y));
    }
    suv = clamp(suv, 0.0, 1.0);
    if (u_chroma_px > 0.1 || u_mode == 4) {
        float sh = max(u_chroma_px, u_mode == 4 ? u_amp_px * 0.4 : 0.0) / max(1.0, u_res.x);
        float r = texture(u_tex, clamp(suv + vec2(sh, 0.0), 0.0, 1.0)).r;
        vec4 g = texture(u_tex, suv);
        float b = texture(u_tex, clamp(suv - vec2(sh, 0.0), 0.0, 1.0)).b;
        fragColor = vec4(r, g.g, b, g.a);
    } else {
        fragColor = texture(u_tex, suv);
    }
}
"""

CAMERA_2D_FRAG_SHADER = """
#version 330
uniform sampler2D u_tex;
uniform vec2 u_res;
uniform float u_zoom;
uniform vec2 u_pan_px;
uniform float u_rot_rad;
uniform vec4 u_bg_col;
in vec2 v_uv;
out vec4 fragColor;

void main() {
    vec2 center = u_res * 0.5;
    vec2 p = v_uv * u_res - center;
    float c = cos(-u_rot_rad);
    float s = sin(-u_rot_rad);
    vec2 pr = vec2(p.x * c - p.y * s, p.x * s + p.y * c);
    vec2 src_px = pr / max(0.05, u_zoom) + center + u_pan_px;
    vec2 suv = src_px / u_res;
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) {
        fragColor = u_bg_col;
        return;
    }
    fragColor = texture(u_tex, suv);
}
"""

BLUR_FRAG_SHADER = """
#version 330
uniform sampler2D u_tex;
uniform vec2 u_step;
in vec2 v_uv;
out vec4 fragColor;

void main() {
    float w0 = 0.2270270;
    float w1 = 0.1945946;
    float w2 = 0.1216216;
    float w3 = 0.0540541;
    float w4 = 0.0162162;
    vec4 acc = texture(u_tex, v_uv) * w0;
    acc += texture(u_tex, clamp(v_uv + u_step * 1.0, vec2(0.0), vec2(1.0))) * w1;
    acc += texture(u_tex, clamp(v_uv - u_step * 1.0, vec2(0.0), vec2(1.0))) * w1;
    acc += texture(u_tex, clamp(v_uv + u_step * 2.0, vec2(0.0), vec2(1.0))) * w2;
    acc += texture(u_tex, clamp(v_uv - u_step * 2.0, vec2(0.0), vec2(1.0))) * w2;
    acc += texture(u_tex, clamp(v_uv + u_step * 3.0, vec2(0.0), vec2(1.0))) * w3;
    acc += texture(u_tex, clamp(v_uv - u_step * 3.0, vec2(0.0), vec2(1.0))) * w3;
    acc += texture(u_tex, clamp(v_uv + u_step * 4.0, vec2(0.0), vec2(1.0))) * w4;
    acc += texture(u_tex, clamp(v_uv - u_step * 4.0, vec2(0.0), vec2(1.0))) * w4;
    fragColor = acc;
}
"""

GLASS_FRAG_SHADER = """
#version 330
uniform sampler2D u_dst;
uniform sampler2D u_blurred;
uniform vec2 u_res;
uniform vec4 u_box;
uniform float u_radius;
uniform vec4 u_tint;
uniform vec4 u_border_col;
uniform float u_border_w;
uniform float u_opacity;
in vec2 v_uv;
out vec4 fragColor;

float sd_round_rect(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main() {
    vec4 dst = texture(u_dst, v_uv);
    vec2 px = v_uv * u_res;
    vec2 center = (u_box.xy + u_box.zw) * 0.5;
    vec2 half_sz = max(vec2(1.0), (u_box.zw - u_box.xy) * 0.5);
    float rad = clamp(u_radius, 0.0, min(half_sz.x, half_sz.y));
    float d = sd_round_rect(px - center, half_sz, rad);
    if (d > 1.5) {
        fragColor = dst;
        return;
    }
    vec4 blur_c = texture(u_blurred, v_uv);
    float ta = clamp(u_tint.a * u_opacity, 0.0, 1.0);
    vec3 frosted = mix(blur_c.rgb, u_tint.rgb, ta);
    float fill_mask = clamp(1.0 - smoothstep(-0.75, 0.75, d), 0.0, 1.0) * u_opacity;
    vec3 out_rgb = mix(dst.rgb, frosted, fill_mask);
    if (u_border_w > 0.05) {
        float edge = clamp(1.0 - smoothstep(0.0, 1.0, abs(d + u_border_w * 0.5) - u_border_w * 0.5), 0.0, 1.0);
        float ba = edge * clamp(u_border_col.a * u_opacity, 0.0, 1.0);
        out_rgb = mix(out_rgb, u_border_col.rgb, ba);
    }
    fragColor = vec4(clamp(out_rgb, 0.0, 1.0), max(dst.a, fill_mask));
}
"""

GRADE_BLOOM_FRAG_SHADER = """
#version 330
uniform sampler2D u_tex;
uniform sampler3D u_lut3d;
uniform int u_use_lut3d;
uniform float u_lut_size;
uniform int u_lut_preset; // 0=none, 1=teal_orange, 2=kodak_2383, 3=noir_clean, 4=warm_doc
uniform float u_lut_strength;
uniform int u_aces;
uniform vec3 u_lift;
uniform vec3 u_gamma;
uniform vec3 u_gain;
uniform float u_halation;
uniform float u_ca_px;
uniform float u_grain;
uniform float u_grain_seed;
uniform vec2 u_texel;
uniform float u_bloom;
uniform float u_vignette;
uniform float u_contrast;
uniform float u_saturation;
uniform float u_exposure;
in vec2 v_uv;
out vec4 fragColor;

vec3 aces_film(vec3 x) {
    return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

vec3 preset_lut(vec3 col, int preset) {
    float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
    if (preset == 1) {
        // cinematic_teal_orange
        vec3 shadows = vec3(0.86, 0.98, 1.12);
        vec3 highs = vec3(1.12, 1.01, 0.88);
        return clamp(col * mix(shadows, highs, smoothstep(0.18, 0.82, luma)), 0.0, 1.0);
    } else if (preset == 2) {
        // kodak_2383 print film curve
        vec3 s = col * col * (3.0 - 2.0 * col);
        s = mix(col, s, 0.42);
        return clamp(s * vec3(1.04, 1.00, 0.95) + vec3(0.012, 0.006, 0.002), 0.0, 1.0);
    } else if (preset == 3) {
        // noir_clean high-contrast silver
        float g = clamp((luma - 0.48) * 1.28 + 0.5, 0.0, 1.0);
        return mix(vec3(g) * vec3(0.96, 0.98, 1.03), col, 0.14);
    } else if (preset == 4) {
        // warm_doc archival documentary
        vec3 w = col * vec3(1.06, 1.01, 0.91) + vec3(0.018, 0.010, -0.004);
        return clamp(mix(vec3(luma), w, 0.88), 0.0, 1.0);
    }
    return col;
}

float hash_grain(vec2 p, float seed) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031 + seed * 0.0173);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z) - 0.5;
}

void main() {
    vec4 base = texture(u_tex, v_uv);
    vec3 col = base.rgb;

    // 1. Radial chromatic aberration (subtle RGB edge fringe)
    if (u_ca_px > 0.05) {
        vec2 cvec = v_uv - 0.5;
        vec2 off = cvec * (u_ca_px * u_texel * 2.0);
        col.r = texture(u_tex, clamp(v_uv + off, vec2(0.0), vec2(1.0))).r;
        col.b = texture(u_tex, clamp(v_uv - off, vec2(0.0), vec2(1.0))).b;
    }

    // 2. Bloom & optical warm halation
    if (u_bloom > 0.001 || u_halation > 0.001) {
        vec3 glow = vec3(0.0);
        float weights[5] = float[](0.227027, 0.1945946, 0.1216216, 0.054054, 0.016216);
        for (int i = 1; i < 5; i++) {
            float off = float(i) * 2.5;
            vec3 s1 = texture(u_tex, clamp(v_uv + vec2(u_texel.x * off, 0.0), vec2(0.0), vec2(1.0))).rgb;
            vec3 s2 = texture(u_tex, clamp(v_uv - vec2(u_texel.x * off, 0.0), vec2(0.0), vec2(1.0))).rgb;
            vec3 s3 = texture(u_tex, clamp(v_uv + vec2(0.0, u_texel.y * off), vec2(0.0), vec2(1.0))).rgb;
            vec3 s4 = texture(u_tex, clamp(v_uv - vec2(0.0, u_texel.y * off), vec2(0.0), vec2(1.0))).rgb;
            glow += (max(vec3(0.0), s1 - 0.65) + max(vec3(0.0), s2 - 0.65) + max(vec3(0.0), s3 - 0.65) + max(vec3(0.0), s4 - 0.65)) * weights[i];
        }
        col += glow * u_bloom;
        col += glow * vec3(1.18, 0.46, 0.16) * u_halation;
    }

    // 3. Exposure, Lift/Gamma/Gain, ACES Filmic tonemap
    col *= pow(2.0, u_exposure);
    col = max(vec3(0.0), (col + u_lift) * u_gain);
    col = pow(max(col, vec3(1e-5)), 1.0 / max(u_gamma, vec3(0.1)));
    if (u_aces == 1) {
        col = aces_film(col);
    }

    // 4. 3D .cube LUT or analytical preset LUT
    if (u_lut_strength > 0.001) {
        if (u_use_lut3d == 1) {
            float ls = max(2.0, u_lut_size);
            vec3 luv = (clamp(col, 0.0, 1.0) * (ls - 1.0) + 0.5) / ls;
            vec3 lut_c = texture(u_lut3d, luv).rgb;
            col = mix(col, lut_c, u_lut_strength);
        } else if (u_lut_preset > 0) {
            col = mix(col, preset_lut(clamp(col, 0.0, 1.0), u_lut_preset), u_lut_strength);
        }
    }

    // 5. Contrast, saturation, vignette, deterministic film grain
    col = (col - 0.5) * u_contrast + 0.5;
    float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(luma), col, u_saturation);
    if (u_vignette > 0.001) {
        vec2 c = v_uv - 0.5;
        float dist = dot(c, c) * 2.0;
        col *= 1.0 - clamp(dist * u_vignette, 0.0, 0.65);
    }
    if (u_grain > 0.0005) {
        vec2 px = v_uv / max(u_texel, vec2(1e-6));
        float g = hash_grain(floor(px), u_grain_seed);
        col += vec3(g) * u_grain;
    }
    fragColor = vec4(clamp(col, 0.0, 1.0), base.a);
}
"""

MOTION_BLUR_FRAG_SHADER = """
#version 330
uniform sampler2D u_tex;
uniform vec2 u_dir;
uniform int u_samples;
in vec2 v_uv;
out vec4 fragColor;

void main() {
    int n = max(1, min(16, u_samples));
    if (n <= 1 || length(u_dir) < 1e-6) {
        fragColor = texture(u_tex, v_uv);
        return;
    }
    vec4 acc = vec4(0.0);
    for (int i = 0; i < 16; i++) {
        if (i >= n) break;
        float t = (float(i) / float(n - 1)) - 0.5;
        acc += texture(u_tex, clamp(v_uv + u_dir * t, vec2(0.0), vec2(1.0)));
    }
    fragColor = acc / float(n);
}
"""


def resolve_media_bin(name: str, env_var: str, default_path: str) -> str:
    ev = os.environ.get(env_var)
    if ev and Path(ev).is_file():
        return ev
    if default_path and Path(default_path).is_file():
        return default_path
    found = shutil.which(name)
    if found:
        return found
    return default_path or name


def resolve_font_dir(env_var: str = "STUDIO_FONT_DIR", default_path: str = "/data/video-studio/fonts") -> Path:
    candidates = [
        os.environ.get(env_var),
        default_path,
        str(Path(__file__).resolve().parent / "fonts"),
        str(Path(__file__).resolve().parent.parent / "fonts"),
        "/usr/share/fonts/truetype/dejavu",
    ]
    for c in candidates:
        if c and Path(c).is_dir():
            return Path(c)
    return Path(default_path)


def _run_nvenc_probe(ffmpeg_bin: str, size: str, preset: str, frames: int = 5, timeout_s: int = 10) -> dict[str, Any]:
    cmd = [
        ffmpeg_bin, "-hide_banner", "-loglevel", "warning", "-y",
        "-f", "lavfi", "-i", f"testsrc=size={size}:rate=30:duration=0.25",
        "-frames:v", str(frames), "-c:v", "h264_nvenc", "-preset", preset,
        "-pix_fmt", "yuv420p", "-f", "null", "-",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s)
        err_txt = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()
        return {"ok": proc.returncode == 0, "size": size, "preset": preset, "returncode": proc.returncode, "stderr": err_txt[-600:] if err_txt else ""}
    except Exception as exc:
        return {"ok": False, "size": size, "preset": preset, "returncode": -1, "stderr": str(exc)[:400]}


def detect_nvenc_support(ffmpeg_bin: str, timeout_s: int = 10) -> dict[str, Any]:
    """Probe `h264_nvenc` at BOTH 256x256 and 1920x1080 with detailed driver diagnostics."""
    ff_ver = ""
    encoder_listed = False
    try:
        vr = subprocess.run([ffmpeg_bin, "-version"], capture_output=True, text=True, timeout=5)
        ff_ver = (vr.stdout or "").splitlines()[0][:160] if vr.stdout else ""
    except Exception:
        pass
    try:
        er = subprocess.run([ffmpeg_bin, "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=5)
        encoder_listed = "h264_nvenc" in (er.stdout or "")
    except Exception:
        pass

    lib_found = ctypes.util.find_library("nvidia-encode")
    lib_files = sorted(set(
        glob.glob("/usr/lib/**/libnvidia-encode.so*", recursive=True)
        + glob.glob("/usr/local/nvidia/lib*/libnvidia-encode.so*")
    ))[:8]
    dev_nodes = sorted(p.name for p in Path("/dev").glob("nvidia*")) if Path("/dev").is_dir() else []

    probe_256 = _run_nvenc_probe(ffmpeg_bin, "256x256", "p4", frames=5, timeout_s=timeout_s)
    if not probe_256["ok"]:
        p256f = _run_nvenc_probe(ffmpeg_bin, "256x256", "fast", frames=5, timeout_s=timeout_s)
        if p256f["ok"]:
            probe_256 = p256f

    probe_1080 = _run_nvenc_probe(ffmpeg_bin, "1920x1080", probe_256["preset"] if probe_256["ok"] else "p4", frames=5, timeout_s=timeout_s)
    if not probe_1080["ok"] and probe_1080["preset"] != "fast":
        p1080f = _run_nvenc_probe(ffmpeg_bin, "1920x1080", "fast", frames=5, timeout_s=timeout_s)
        if p1080f["ok"]:
            probe_1080 = p1080f

    ok = bool(probe_256["ok"] and probe_1080["ok"])
    reason = "verified_256x256_and_1080p_encode" if ok else (
        (probe_1080["stderr"] or probe_256["stderr"] or "nvenc_unavailable").splitlines()[-1][:260]
    )
    return {
        "nvenc_available": ok,
        "encoder": "h264_nvenc" if ok else "libx264",
        "nvenc_preset": probe_1080["preset"] if ok else None,
        "ffmpeg_version": ff_ver,
        "h264_nvenc_listed": encoder_listed,
        "libnvidia_encode": lib_found or (lib_files[0] if lib_files else None),
        "libnvidia_encode_files": lib_files,
        "nvidia_devices": dev_nodes,
        "probe_256x256": probe_256,
        "probe_1080p": probe_1080,
        "reason": reason,
    }


def is_hardware_gl(vendor: str, renderer: str) -> bool:
    combined = f"{vendor} {renderer}".strip()
    if not combined or SOFTWARE_RENDERER_RE.search(combined):
        return False
    return bool(HARDWARE_VENDOR_RE.search(combined))


LUT_PRESET_IDS = {
    "none": 0,
    "cinematic_teal_orange": 1,
    "kodak_2383": 2,
    "noir_clean": 3,
    "warm_doc": 4,
    "custom_cube": 0,
}


def load_cube_lut(cube_path: str | Path) -> tuple[int, bytes] | None:
    """Parse an Adobe/Iridas .cube 3D LUT file into (size, float32 RGB bytes)."""
    cp = Path(cube_path)
    if not cp.is_file():
        return None
    size = 0
    vals: list[float] = []
    for raw in cp.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith("TITLE") or line.startswith("DOMAIN_"):
            continue
        if line.startswith("LUT_3D_SIZE"):
            parts = line.split()
            if len(parts) >= 2:
                size = int(parts[1])
            continue
        parts = line.split()
        if len(parts) == 3:
            try:
                vals.extend((float(parts[0]), float(parts[1]), float(parts[2])))
            except ValueError:
                pass
    if size < 2 or len(vals) != size * size * size * 3:
        return None
    import struct
    return size, struct.pack(f"<{len(vals)}f", *vals)


class ModernGLCompositor:
    """Headless ModernGL GLSL compositor v3 with GPU gradients, tight-sprite transforms, motion blur, shadow, glow & masks."""

    def __init__(
        self,
        width: int,
        height: int,
        require_gpu: bool = False,
        preferred_backend: str = "egl",
        max_cached_textures: int = 128,
        max_cached_sprites: int = 256,
    ) -> None:
        import moderngl

        self.width = int(width)
        self.height = int(height)
        self.require_gpu = bool(require_gpu)
        self.max_cached_textures = max(8, int(max_cached_textures))
        self.max_cached_sprites = max(16, int(max_cached_sprites))
        self._closed = False
        self._moderngl = moderngl

        backend_used = preferred_backend
        try:
            self.ctx = moderngl.create_standalone_context(backend=preferred_backend, require=330)
        except Exception as egl_exc:
            if self.require_gpu:
                raise RuntimeError(
                    f"STRICT_GPU_COMPOSITOR_ERROR: failed to create '{preferred_backend}' OpenGL context: {egl_exc}"
                ) from egl_exc
            backend_used = "standalone_default"
            self.ctx = moderngl.create_standalone_context(require=330)

        info = self.ctx.info or {}
        self.gl_vendor = str(info.get("GL_VENDOR") or "")
        self.gl_renderer = str(info.get("GL_RENDERER") or "")
        self.gl_version = str(info.get("GL_VERSION") or "")
        self.hardware_accelerated = is_hardware_gl(self.gl_vendor, self.gl_renderer)
        self.backend = backend_used
        self.actual_compositor = (
            "moderngl_glsl_egl_gpu_v4" if self.hardware_accelerated else "moderngl_glsl_cpu_gl_v4"
        )

        if self.require_gpu and not self.hardware_accelerated:
            vr, rr = self.gl_vendor, self.gl_renderer
            self.release()
            raise RuntimeError(
                f"STRICT_GPU_COMPOSITOR_ERROR: non-hardware GL renderer detected (vendor={vr!r}, renderer={rr!r}); refusing software fallback"
            )

        quad = np.array([-1.0, -1.0, 0.0, 0.0, 1.0, -1.0, 1.0, 0.0, -1.0, 1.0, 0.0, 1.0, 1.0, 1.0, 1.0, 1.0], dtype="f4")
        self.vbo = self.ctx.buffer(quad.tobytes())
        self.prog_blit = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=BLIT_FRAG_SHADER)
        self.prog_grad = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=GRADIENT_FRAG_SHADER)
        self.prog_composite = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=COMPOSITE_FRAG_SHADER)
        self.prog_sprite = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=SPRITE_COMPOSITE_FRAG_SHADER)
        self.prog_blur = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=BLUR_FRAG_SHADER)
        self.prog_glass = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=GLASS_FRAG_SHADER)
        self.prog_grade = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=GRADE_BLOOM_FRAG_SHADER)
        self.prog_mblur = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=MOTION_BLUR_FRAG_SHADER)
        self.prog_cam2d = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=CAMERA_2D_FRAG_SHADER)
        self.prog_distort = self.ctx.program(vertex_shader=QUAD_VERT_SHADER, fragment_shader=DISTORTION_FRAG_SHADER)

        self.vao_blit = self.ctx.vertex_array(self.prog_blit, [(self.vbo, "2f 2f", "in_pos", "in_uv")])
        self.vao_grad = self.ctx.vertex_array(self.prog_grad, [(self.vbo, "2f 2f", "in_pos", "in_uv")])
        self.vao_composite = self.ctx.vertex_array(self.prog_composite, [(self.vbo, "2f 2f", "in_pos", "in_uv")])
        self.vao_sprite = self.ctx.vertex_array(self.prog_sprite, [(self.vbo, "2f 2f", "in_pos", "in_uv")])
        self.vao_blur = self.ctx.vertex_array(self.prog_blur, [(self.vbo, "2f 2f", "in_pos", "in_uv")])
        self.vao_glass = self.ctx.vertex_array(self.prog_glass, [(self.vbo, "2f 2f", "in_pos", "in_uv")])
        self.vao_grade = self.ctx.vertex_array(self.prog_grade, [(self.vbo, "2f 2f", "in_pos", "in_uv")])
        self.vao_mblur = self.ctx.vertex_array(self.prog_mblur, [(self.vbo, "2f 2f", "in_pos", "in_uv")])
        self.vao_cam2d = self.ctx.vertex_array(self.prog_cam2d, [(self.vbo, "2f 2f", "in_pos", "in_uv")])
        self.vao_distort = self.ctx.vertex_array(self.prog_distort, [(self.vbo, "2f 2f", "in_pos", "in_uv")])

        self._tex_ping = self.ctx.texture((self.width, self.height), 4)
        self._tex_pong = self.ctx.texture((self.width, self.height), 4)
        self._tex_blur_a = self.ctx.texture((self.width, self.height), 4)
        self._tex_blur_b = self.ctx.texture((self.width, self.height), 4)
        self._tex_sil = self.ctx.texture((self.width, self.height), 4)
        for tx in (self._tex_ping, self._tex_pong, self._tex_blur_a, self._tex_blur_b, self._tex_sil):
            tx.filter = (moderngl.LINEAR, moderngl.LINEAR)
        self._fbo_ping = self.ctx.framebuffer(color_attachments=[self._tex_ping])
        self._fbo_pong = self.ctx.framebuffer(color_attachments=[self._tex_pong])
        self._fbo_blur_a = self.ctx.framebuffer(color_attachments=[self._tex_blur_a])
        self._fbo_blur_b = self.ctx.framebuffer(color_attachments=[self._tex_blur_b])
        self._fbo_sil = self.ctx.framebuffer(color_attachments=[self._tex_sil])
        self._tex_plate_rgb = self.ctx.texture((self.width, self.height), 3)
        self._tex_scratch_rgba = self.ctx.texture((self.width, self.height), 4)
        self._tex_dummy_mask = self.ctx.texture((2, 2), 4)
        self._tex_dummy_mask.write(bytes([255] * 16))
        self._tex_dummy_clear = self.ctx.texture((2, 2), 4)
        self._tex_dummy_clear.write(bytes([0] * 16))
        self._active_idx = 0

        self._layer_tex_cache: OrderedDict[str, Any] = OrderedDict()
        self._sprite_tex_cache: OrderedDict[str, tuple[Any, int, int]] = OrderedDict()
        self.upload_bytes = 0
        self.readback_bytes = 0
        self.tex_cache_hits = 0
        self.tex_cache_misses = 0
        self.sprite_cache_hits = 0
        self.sprite_cache_misses = 0
        self.gpu_gradients_drawn = 0
        self.gpu_shadows_drawn = 0
        self.gpu_motion_blurs_drawn = 0
        self.gpu_tilts_drawn = 0
        self.gpu_film_posts_drawn = 0
        self.gpu_cam2d_drawn = 0
        self.gpu_distortions_drawn = 0
        self._tex_lut3d_dummy = self.ctx.texture3d((2, 2, 2), 3, dtype="f4")
        self._tex_lut3d_cache: dict[str, Any] = {}

    def _active_fbo(self) -> Any:
        return self._fbo_ping if self._active_idx == 0 else self._fbo_pong

    def _active_tex(self) -> Any:
        return self._tex_ping if self._active_idx == 0 else self._tex_pong

    def _inactive_fbo(self) -> Any:
        return self._fbo_pong if self._active_idx == 0 else self._fbo_ping

    def _swap(self) -> None:
        self._active_idx = 1 - self._active_idx

    def metadata(self) -> dict[str, Any]:
        return {
            "actual_compositor": self.actual_compositor,
            "backend": self.backend,
            "gl_vendor": self.gl_vendor,
            "gl_renderer": self.gl_renderer,
            "gl_version": self.gl_version,
            "hardware_accelerated": self.hardware_accelerated,
            "moderngl_version": getattr(self._moderngl, "__version__", "unknown"),
            "pipeline": "ping_pong_fbo_sprite_atlas_v4",
        }

    def get_transfer_stats(self) -> dict[str, Any]:
        return {
            "upload_bytes": self.upload_bytes,
            "upload_mb": round(self.upload_bytes / (1024 * 1024), 2),
            "readback_bytes": self.readback_bytes,
            "readback_mb": round(self.readback_bytes / (1024 * 1024), 2),
            "tex_cache_hits": self.tex_cache_hits,
            "tex_cache_misses": self.tex_cache_misses,
            "cached_textures": len(self._layer_tex_cache),
            "sprite_cache_hits": self.sprite_cache_hits,
            "sprite_cache_misses": self.sprite_cache_misses,
            "cached_sprites": len(self._sprite_tex_cache),
            "gpu_gradients_drawn": self.gpu_gradients_drawn,
            "gpu_shadows_drawn": self.gpu_shadows_drawn,
            "gpu_motion_blurs_drawn": self.gpu_motion_blurs_drawn,
            "gpu_tilts_drawn": self.gpu_tilts_drawn,
            "gpu_film_posts_drawn": self.gpu_film_posts_drawn,
            "gpu_cam2d_drawn": self.gpu_cam2d_drawn,
            "gpu_distortions_drawn": self.gpu_distortions_drawn,
        }

    def _blur_texture_to_b(self, src_tex: Any, radius: float) -> Any:
        scale = max(0.5, float(radius) * 0.45)
        self._fbo_blur_a.use()
        self.ctx.clear(0.0, 0.0, 0.0, 0.0)
        src_tex.use(location=0)
        self.prog_blur["u_tex"].value = 0
        self.prog_blur["u_step"].value = (scale / max(1.0, float(self.width)), 0.0)
        self.vao_blur.render(self._moderngl.TRIANGLE_STRIP)

        self._fbo_blur_b.use()
        self.ctx.clear(0.0, 0.0, 0.0, 0.0)
        self._tex_blur_a.use(location=0)
        self.prog_blur["u_tex"].value = 0
        self.prog_blur["u_step"].value = (0.0, scale / max(1.0, float(self.height)))
        self.vao_blur.render(self._moderngl.TRIANGLE_STRIP)
        return self._tex_blur_b

    # ---------------- v3 GPU Gradient, Sprite, Shadow, Glow & Mask API ----------------

    def begin_frame(self, bg_rgba: tuple[int, int, int, int]) -> None:
        self._active_idx = 0
        self._fbo_ping.use()
        self.ctx.clear(bg_rgba[0] / 255.0, bg_rgba[1] / 255.0, bg_rgba[2] / 255.0, bg_rgba[3] / 255.0)

    def upload_plate_rgb(self, rgb_bytes: bytes) -> None:
        expected = self.width * self.height * 3
        if len(rgb_bytes) != expected:
            return
        self._tex_plate_rgb.write(rgb_bytes)
        self.upload_bytes += expected
        self._active_fbo().use()
        self._tex_plate_rgb.use(location=0)
        self.prog_blit["u_tex"].value = 0
        self.vao_blit.render(self._moderngl.TRIANGLE_STRIP)

    def draw_gradient_gpu(
        self,
        kind: str,
        angle_deg: float,
        stops: list[tuple[float, tuple[int, int, int, int]]],
        opacity: float = 1.0,
        blend_mode: str = "normal",
        rect: tuple[float, float, float, float] | None = None,
    ) -> None:
        """Render and alpha-composite linear/radial gradient entirely on GPU (0 bytes uploaded)."""
        stops_s = sorted(stops or [(0.0, (6, 18, 31, 255)), (1.0, (16, 40, 72, 255))], key=lambda s: s[0])[:12]
        if len(stops_s) == 1:
            stops_s = [stops_s[0], (1.0, stops_s[0][1])]
        cols = [(0.0, 0.0, 0.0, 1.0)] * 12
        pos = [1.0] * 12
        for i, (at, rgba) in enumerate(stops_s):
            pos[i] = float(max(0.0, min(1.0, at)))
            cols[i] = (rgba[0] / 255.0, rgba[1] / 255.0, rgba[2] / 255.0, rgba[3] / 255.0)
        if rect is not None:
            nx0 = float(rect[0]) / max(1.0, float(self.width))
            ny0 = float(rect[1]) / max(1.0, float(self.height))
            nx1 = float(rect[2]) / max(1.0, float(self.width))
            ny1 = float(rect[3]) / max(1.0, float(self.height))
            norm_rect = (nx0, ny0, nx1, ny1)
        else:
            norm_rect = (0.0, 0.0, 1.0, 1.0)
        src_tex = self._active_tex()
        out_fbo = self._inactive_fbo()
        out_fbo.use()
        src_tex.use(location=0)
        self.prog_grad["u_dst"].value = 0
        self.prog_grad["u_mode"].value = BLEND_MODE_IDS.get(blend_mode, 0)
        self.prog_grad["u_rect"].value = norm_rect
        self.prog_grad["u_kind"].value = 1 if kind == "radial" else 0
        self.prog_grad["u_angle_rad"].value = math.radians(float(angle_deg))
        self.prog_grad["u_stop_count"].value = len(stops_s)
        self.prog_grad["u_stop_colors"].value = cols
        self.prog_grad["u_stop_pos"].value = pos
        self.prog_grad["u_opacity"].value = float(max(0.0, min(1.0, opacity)))
        self.prog_grad["u_res"].value = (float(self.width), float(self.height))
        self.vao_grad.render(self._moderngl.TRIANGLE_STRIP)
        self._swap()
        self.gpu_gradients_drawn += 1

    def has_cached_sprite(self, sprite_key: str) -> bool:
        return sprite_key in self._sprite_tex_cache

    def has_cached_texture(self, cache_key: str) -> bool:
        return cache_key in self._layer_tex_cache

    def get_or_upload_sprite(self, sprite_key: str, img: "Image.Image | None") -> tuple[Any, int, int] | None:
        if sprite_key in self._sprite_tex_cache:
            self._sprite_tex_cache.move_to_end(sprite_key)
            self.sprite_cache_hits += 1
            return self._sprite_tex_cache[sprite_key]
        if img is None:
            return None
        rgba = img if img.mode == "RGBA" else img.convert("RGBA")
        sw, sh = max(1, rgba.width), max(1, rgba.height)
        raw = rgba.tobytes()
        self.sprite_cache_misses += 1
        while len(self._sprite_tex_cache) >= self.max_cached_sprites:
            _, (old_tex, _, _) = self._sprite_tex_cache.popitem(last=False)
            try:
                old_tex.release()
            except Exception:
                pass
        tex = self.ctx.texture((sw, sh), 4)
        tex.filter = (self._moderngl.LINEAR, self._moderngl.LINEAR)
        tex.write(raw)
        self.upload_bytes += len(raw)
        entry = (tex, sw, sh)
        self._sprite_tex_cache[sprite_key] = entry
        return entry

    def _run_sprite_pass(
        self,
        dst_tex: Any,
        out_fbo: Any,
        sprite_tex: Any,
        sw: int,
        sh: int,
        dst_x: float,
        dst_y: float,
        scale_x: float = 1.0,
        scale_y: float = 1.0,
        pivot_x: float = 0.0,
        pivot_y: float = 0.0,
        rotation_deg: float = 0.0,
        opacity: float = 1.0,
        blend_mode: str = "normal",
        vel_px: tuple[float, float] = (0.0, 0.0),
        mb_samples: int = 1,
        mask_tex: Any | None = None,
        tint_only: bool = False,
        tint_rgba: tuple[int, int, int, int] = (0, 0, 0, 255),
        rotation_x_deg: float = 0.0,
        rotation_y_deg: float = 0.0,
        perspective_px: float = 1200.0,
        sheen_spec: dict[str, Any] | None = None,
        hex_to_rgba_fn: Any = None,
    ) -> None:
        out_fbo.use()
        dst_tex.use(location=0)
        sprite_tex.use(location=1)
        (mask_tex if mask_tex is not None else self._tex_dummy_mask).use(location=2)
        self.prog_sprite["u_dst"].value = 0
        self.prog_sprite["u_sprite"].value = 1
        self.prog_sprite["u_mask"].value = 2
        self.prog_sprite["u_use_mask"].value = 1 if mask_tex is not None else 0
        self.prog_sprite["u_res"].value = (float(self.width), float(self.height))
        self.prog_sprite["u_sprite_size"].value = (float(sw), float(sh))
        self.prog_sprite["u_dst_pos"].value = (float(dst_x), float(dst_y))
        self.prog_sprite["u_scale"].value = (float(scale_x), float(scale_y))
        self.prog_sprite["u_pivot"].value = (float(pivot_x), float(pivot_y))
        self.prog_sprite["u_rot_rad"].value = math.radians(float(rotation_deg))
        self.prog_sprite["u_rot_xy"].value = (math.radians(float(rotation_x_deg)), math.radians(float(rotation_y_deg)))
        self.prog_sprite["u_persp_px"].value = float(max(200.0, perspective_px))
        if sheen_spec and sheen_spec.get("enabled"):
            self.prog_sprite["u_sheen_pos"].value = float(sheen_spec.get("position", 0.5))
            self.prog_sprite["u_sheen_width"].value = float(max(0.02, sheen_spec.get("width", 0.18)))
            self.prog_sprite["u_sheen_intensity"].value = float(max(0.0, sheen_spec.get("intensity", 0.55)))
            self.prog_sprite["u_sheen_angle_rad"].value = math.radians(float(sheen_spec.get("angle_deg", 24.0)))
            scol = hex_to_rgba_fn(sheen_spec.get("color", "#FFFFFF"), 1.0) if hex_to_rgba_fn else (255, 255, 255, 255)
            self.prog_sprite["u_sheen_col"].value = (scol[0] / 255.0, scol[1] / 255.0, scol[2] / 255.0)
        else:
            self.prog_sprite["u_sheen_pos"].value = 0.5
            self.prog_sprite["u_sheen_width"].value = 0.18
            self.prog_sprite["u_sheen_intensity"].value = 0.0
            self.prog_sprite["u_sheen_angle_rad"].value = 0.42
            self.prog_sprite["u_sheen_col"].value = (1.0, 1.0, 1.0)
        self.prog_sprite["u_vel_px"].value = (float(vel_px[0]), float(vel_px[1]))
        self.prog_sprite["u_mb_samples"].value = int(max(1, min(9, mb_samples)))
        self.prog_sprite["u_mode"].value = BLEND_MODE_IDS.get(blend_mode, 0)
        self.prog_sprite["u_opacity"].value = float(max(0.0, min(1.0, opacity)))
        self.prog_sprite["u_tint_only"].value = 1 if tint_only else 0
        self.prog_sprite["u_tint_col"].value = (tint_rgba[0] / 255.0, tint_rgba[1] / 255.0, tint_rgba[2] / 255.0, tint_rgba[3] / 255.0)
        self.vao_sprite.render(self._moderngl.TRIANGLE_STRIP)

    def composite_sprite_gpu(
        self,
        sprite_key: str,
        img: "Image.Image | None",
        dst_x: float,
        dst_y: float,
        scale_x: float = 1.0,
        scale_y: float = 1.0,
        pivot_x: float = 0.0,
        pivot_y: float = 0.0,
        rotation_deg: float = 0.0,
        opacity: float = 1.0,
        blend_mode: str = "normal",
        blur_radius: float = 0.0,
        vel_px: tuple[float, float] = (0.0, 0.0),
        mb_samples: int = 1,
        mask_tex: Any | None = None,
        shadow_spec: dict[str, Any] | None = None,
        glow_spec: dict[str, Any] | None = None,
        hex_to_rgba_fn: Any = None,
        rotation_x_deg: float = 0.0,
        rotation_y_deg: float = 0.0,
        perspective_px: float = 1200.0,
        sheen_spec: dict[str, Any] | None = None,
    ) -> bool:
        """Composite a cached tight sprite with GPU transform, motion blur, shadow, glow, blur & mask."""
        ent = self.get_or_upload_sprite(sprite_key, img)
        if ent is None:
            return False
        tex, sw, sh = ent
        if mb_samples > 1 and math.hypot(vel_px[0], vel_px[1]) >= 0.25:
            self.gpu_motion_blurs_drawn += 1
        if abs(rotation_x_deg) > 0.05 or abs(rotation_y_deg) > 0.05:
            self.gpu_tilts_drawn += 1

        # Optional GPU outer glow (drawn under sprite)
        if glow_spec and hex_to_rgba_fn:
            gr = float(glow_spec.get("radius", 16.0))
            gi = float(glow_spec.get("intensity", 0.6))
            gc = hex_to_rgba_fn(glow_spec.get("color", "#5EF0D2"), min(1.0, gi))
            self._fbo_sil.use()
            self.ctx.clear(0.0, 0.0, 0.0, 0.0)
            self._run_sprite_pass(
                self._tex_dummy_clear, self._fbo_sil, tex, sw, sh,
                dst_x, dst_y, scale_x, scale_y, pivot_x, pivot_y, rotation_deg,
                opacity, "normal", vel_px, mb_samples, None, True, gc, rotation_x_deg, rotation_y_deg, perspective_px,
            )
            blurred = self._blur_texture_to_b(self._tex_sil, gr)
            self._inactive_fbo().use()
            self._active_tex().use(location=0)
            blurred.use(location=1)
            self.prog_composite["u_dst"].value = 0
            self.prog_composite["u_src"].value = 1
            self.prog_composite["u_mode"].value = BLEND_MODE_IDS["normal"]
            self.prog_composite["u_opacity"].value = 1.0
            self.vao_composite.render(self._moderngl.TRIANGLE_STRIP)
            self._swap()
            self.gpu_shadows_drawn += 1

        # Optional GPU drop shadow (drawn under sprite)
        if shadow_spec and hex_to_rgba_fn:
            sx_off = float(shadow_spec.get("x", 0.0))
            sy_off = float(shadow_spec.get("y", 12.0))
            s_blur = float(shadow_spec.get("blur", 18.0))
            sc = hex_to_rgba_fn(shadow_spec.get("color", "rgba(0,0,0,0.45)"), 1.0)
            self._fbo_sil.use()
            self.ctx.clear(0.0, 0.0, 0.0, 0.0)
            self._run_sprite_pass(
                self._tex_dummy_clear, self._fbo_sil, tex, sw, sh,
                dst_x + sx_off, dst_y + sy_off, scale_x, scale_y, pivot_x, pivot_y, rotation_deg,
                opacity, "normal", vel_px, mb_samples, None, True, sc, rotation_x_deg, rotation_y_deg, perspective_px,
            )
            sh_tex = self._blur_texture_to_b(self._tex_sil, s_blur) if s_blur > 0.25 else self._tex_sil
            self._inactive_fbo().use()
            self._active_tex().use(location=0)
            sh_tex.use(location=1)
            self.prog_composite["u_dst"].value = 0
            self.prog_composite["u_src"].value = 1
            self.prog_composite["u_mode"].value = BLEND_MODE_IDS["normal"]
            self.prog_composite["u_opacity"].value = 1.0
            self.vao_composite.render(self._moderngl.TRIANGLE_STRIP)
            self._swap()
            self.gpu_shadows_drawn += 1

        # If sprite requires Gaussian blur / DOF, render transformed into _fbo_sil, blur on GPU, composite
        if blur_radius > 0.25:
            self._fbo_sil.use()
            self.ctx.clear(0.0, 0.0, 0.0, 0.0)
            self._run_sprite_pass(
                self._tex_dummy_clear, self._fbo_sil, tex, sw, sh,
                dst_x, dst_y, scale_x, scale_y, pivot_x, pivot_y, rotation_deg,
                opacity, "normal", vel_px, mb_samples, mask_tex, False, (0, 0, 0, 255), rotation_x_deg, rotation_y_deg, perspective_px, sheen_spec, hex_to_rgba_fn,
            )
            blurred = self._blur_texture_to_b(self._tex_sil, blur_radius)
            self._inactive_fbo().use()
            self._active_tex().use(location=0)
            blurred.use(location=1)
            self.prog_composite["u_dst"].value = 0
            self.prog_composite["u_src"].value = 1
            self.prog_composite["u_mode"].value = BLEND_MODE_IDS.get(blend_mode, 0)
            self.prog_composite["u_opacity"].value = 1.0
            self.vao_composite.render(self._moderngl.TRIANGLE_STRIP)
            self._swap()
            return True

        self._run_sprite_pass(
            self._active_tex(), self._inactive_fbo(), tex, sw, sh,
            dst_x, dst_y, scale_x, scale_y, pivot_x, pivot_y, rotation_deg,
            opacity, blend_mode, vel_px, mb_samples, mask_tex, False, (0, 0, 0, 255), rotation_x_deg, rotation_y_deg, perspective_px, sheen_spec, hex_to_rgba_fn,
        )
        self._swap()
        return True

    def _get_or_upload_layer_tex(self, cache_key: str | None, img: "Image.Image | None") -> Any:
        if cache_key and cache_key in self._layer_tex_cache:
            self._layer_tex_cache.move_to_end(cache_key)
            self.tex_cache_hits += 1
            return self._layer_tex_cache[cache_key]
        if img is None:
            return None
        rgba = img if img.mode == "RGBA" else img.convert("RGBA")
        if rgba.size != (self.width, self.height):
            rgba = rgba.resize((self.width, self.height), Image.Resampling.LANCZOS)
        raw = rgba.tobytes()
        if cache_key:
            self.tex_cache_misses += 1
            while len(self._layer_tex_cache) >= self.max_cached_textures:
                _, old_tex = self._layer_tex_cache.popitem(last=False)
                try:
                    old_tex.release()
                except Exception:
                    pass
            tex = self.ctx.texture((self.width, self.height), 4)
            tex.filter = (self._moderngl.LINEAR, self._moderngl.LINEAR)
            tex.write(raw)
            self.upload_bytes += len(raw)
            self._layer_tex_cache[cache_key] = tex
            return tex
        self._tex_scratch_rgba.write(raw)
        self.upload_bytes += len(raw)
        return self._tex_scratch_rgba

    def composite_cached_layer(
        self,
        cache_key: str | None,
        img: "Image.Image | None",
        blend_mode: str = "normal",
        opacity: float = 1.0,
        blur_radius: float = 0.0,
    ) -> bool:
        src_tex = self._get_or_upload_layer_tex(cache_key, img)
        if src_tex is None:
            return False
        if blur_radius > 0.25:
            src_tex = self._blur_texture_to_b(src_tex, blur_radius)
        dst_tex = self._active_tex()
        out_fbo = self._inactive_fbo()
        out_fbo.use()
        dst_tex.use(location=0)
        src_tex.use(location=1)
        self.prog_composite["u_dst"].value = 0
        self.prog_composite["u_src"].value = 1
        self.prog_composite["u_mode"].value = BLEND_MODE_IDS.get(blend_mode, 0)
        self.prog_composite["u_opacity"].value = float(max(0.0, min(1.0, opacity)))
        self.vao_composite.render(self._moderngl.TRIANGLE_STRIP)
        self._swap()
        return True

    def apply_frosted_glass(
        self,
        box: tuple[float, float, float, float],
        radius: float,
        tint_rgba: tuple[int, int, int, int],
        border_rgba: tuple[int, int, int, int],
        border_width: float,
        blur_radius: float = 16.0,
        opacity: float = 1.0,
    ) -> None:
        dst_tex = self._active_tex()
        blurred_tex = self._blur_texture_to_b(dst_tex, blur_radius)
        out_fbo = self._inactive_fbo()
        out_fbo.use()
        dst_tex.use(location=0)
        blurred_tex.use(location=1)
        self.prog_glass["u_dst"].value = 0
        self.prog_glass["u_blurred"].value = 1
        self.prog_glass["u_res"].value = (float(self.width), float(self.height))
        self.prog_glass["u_box"].value = (float(box[0]), float(box[1]), float(box[2]), float(box[3]))
        self.prog_glass["u_radius"].value = float(max(0.0, radius))
        self.prog_glass["u_tint"].value = (tint_rgba[0] / 255.0, tint_rgba[1] / 255.0, tint_rgba[2] / 255.0, tint_rgba[3] / 255.0)
        self.prog_glass["u_border_col"].value = (border_rgba[0] / 255.0, border_rgba[1] / 255.0, border_rgba[2] / 255.0, border_rgba[3] / 255.0)
        self.prog_glass["u_border_w"].value = float(max(0.0, border_width))
        self.prog_glass["u_opacity"].value = float(max(0.0, min(1.0, opacity)))
        self.vao_glass.render(self._moderngl.TRIANGLE_STRIP)
        self._swap()

    def end_frame_rgb_bytes(self) -> bytes:
        data = self._active_fbo().read(components=3)
        self.readback_bytes += len(data)
        return data

    # ---------------- Backward-Compatible Image Helpers ----------------

    def _upload_rgba(self, tex: Any, img: "Image.Image") -> None:
        if img.mode != "RGBA":
            img = img.convert("RGBA")
        if img.size != (self.width, self.height):
            img = img.resize((self.width, self.height), Image.Resampling.LANCZOS)
        raw = img.tobytes()
        tex.write(raw)
        self.upload_bytes += len(raw)

    def _readback_rgba(self, fbo: Any) -> "Image.Image":
        data = fbo.read(components=4)
        self.readback_bytes += len(data)
        return Image.frombytes("RGBA", (self.width, self.height), data)

    def composite(self, dst_img: "Image.Image", src_img: "Image.Image", blend_mode: str = "normal", opacity: float = 1.0) -> "Image.Image":
        self._upload_rgba(self._tex_ping, dst_img)
        self._upload_rgba(self._tex_scratch_rgba, src_img)
        self._fbo_pong.use()
        self.ctx.clear(0.0, 0.0, 0.0, 0.0)
        self._tex_ping.use(location=0)
        self._tex_scratch_rgba.use(location=1)
        self.prog_composite["u_dst"].value = 0
        self.prog_composite["u_src"].value = 1
        self.prog_composite["u_mode"].value = BLEND_MODE_IDS.get(blend_mode, 0)
        self.prog_composite["u_opacity"].value = float(max(0.0, min(1.0, opacity)))
        self.vao_composite.render(self._moderngl.TRIANGLE_STRIP)
        return self._readback_rgba(self._fbo_pong)

    def _bind_film_post_uniforms(self, grade: dict[str, Any], grain_seed: float = 0.0, cube_lut_path: str | None = None) -> None:
        self.prog_grade["u_tex"].value = 0
        lut_preset = str(grade.get("lut_preset", "none"))
        use_lut3d = 0
        if cube_lut_path and lut_preset == "custom_cube":
            if cube_lut_path not in self._tex_lut3d_cache:
                parsed = load_cube_lut(cube_lut_path)
                if parsed is not None:
                    sz, raw_b = parsed
                    ltex = self.ctx.texture3d((sz, sz, sz), 3, raw_b, dtype="f4")
                    ltex.filter = (self._moderngl.LINEAR, self._moderngl.LINEAR)
                    ltex.repeat_x = False
                    ltex.repeat_y = False
                    ltex.repeat_z = False
                    self._tex_lut3d_cache[cube_lut_path] = ltex
            if cube_lut_path in self._tex_lut3d_cache:
                self._tex_lut3d_cache[cube_lut_path].use(location=3)
                use_lut3d = 1
        if not use_lut3d:
            self._tex_lut3d_dummy.use(location=3)
        self.prog_grade["u_lut3d"].value = 3
        self.prog_grade["u_use_lut3d"].value = use_lut3d
        self.prog_grade["u_lut_size"].value = float(self._tex_lut3d_cache[cube_lut_path].size[0] if (use_lut3d and cube_lut_path in self._tex_lut3d_cache) else 2.0)
        self.prog_grade["u_lut_preset"].value = LUT_PRESET_IDS.get(lut_preset, 0)
        self.prog_grade["u_lut_strength"].value = float(max(0.0, min(1.0, grade.get("lut_strength", 0.0 if lut_preset == "none" else 0.75))))
        self.prog_grade["u_aces"].value = 1 if grade.get("aces_tonemap") else 0
        lift = grade.get("lift") or [0.0, 0.0, 0.0]
        gamma = grade.get("gamma") or [1.0, 1.0, 1.0]
        gain = grade.get("gain") or [1.0, 1.0, 1.0]
        self.prog_grade["u_lift"].value = (float(lift[0]), float(lift[1]), float(lift[2]))
        self.prog_grade["u_gamma"].value = (float(gamma[0]), float(gamma[1]), float(gamma[2]))
        self.prog_grade["u_gain"].value = (float(gain[0]), float(gain[1]), float(gain[2]))
        self.prog_grade["u_halation"].value = float(max(0.0, min(1.5, grade.get("halation", 0.0))))
        self.prog_grade["u_ca_px"].value = float(max(0.0, min(8.0, grade.get("chromatic_aberration", 0.0))))
        self.prog_grade["u_grain"].value = float(max(0.0, min(0.3, grade.get("film_grain", 0.0))))
        self.prog_grade["u_grain_seed"].value = float(grain_seed)
        self.prog_grade["u_texel"].value = (1.0 / max(1, self.width), 1.0 / max(1, self.height))
        self.prog_grade["u_bloom"].value = float(max(0.0, grade.get("bloom", 0.0)))
        self.prog_grade["u_vignette"].value = float(max(0.0, grade.get("vignette", 0.0)))
        self.prog_grade["u_contrast"].value = float(max(0.2, min(3.0, grade.get("contrast", 1.0))))
        self.prog_grade["u_saturation"].value = float(max(0.0, min(3.0, grade.get("saturation", 1.0))))
        self.prog_grade["u_exposure"].value = float(max(-4.0, min(4.0, grade.get("exposure", 0.0))))

    def apply_distortion_gpu(self, dist: dict[str, Any], frame: int) -> None:
        """Apply bounded wave/ripple/turbulence/chromatic distortion directly on active FBO."""
        mode_map = {"wave": 1, "ripple": 2, "turbulence": 3, "chromatic": 4}
        m = mode_map.get(str(dist.get("type") or "none"), 0)
        amp = max(0.0, min(60.0, float(dist.get("amplitude") or 0.0)))
        ch = max(0.0, min(24.0, float(dist.get("chroma_px") or 0.0)))
        if m == 0 or (amp < 0.05 and ch < 0.1):
            return
        ctr = dist.get("center") or [0.5, 0.5]
        freq = max(0.1, min(20.0, float(dist.get("frequency") or 3.0)))
        spd = max(-10.0, min(10.0, float(dist.get("speed") or 1.0)))
        self._inactive_fbo().use()
        self._active_tex().use(location=0)
        self.prog_distort["u_tex"].value = 0
        self.prog_distort["u_res"].value = (float(self.width), float(self.height))
        self.prog_distort["u_mode"].value = m
        self.prog_distort["u_amp_px"].value = amp
        self.prog_distort["u_freq"].value = freq
        self.prog_distort["u_time"].value = float(frame) * 0.12 * spd
        self.prog_distort["u_center"].value = (float(ctr[0]), float(ctr[1]))
        self.prog_distort["u_chroma_px"].value = ch
        self.vao_distort.render(self._moderngl.TRIANGLE_STRIP)
        self._swap()
        self.gpu_distortions_drawn += 1

    def apply_camera_2d_gpu(self, zoom: float = 1.0, pan_x: float = 0.0, pan_y: float = 0.0, rot_deg: float = 0.0, bg_rgba: tuple[int, int, int, int] = (6, 17, 32, 255)) -> None:
        """Apply 2D camera zoom/pan/rotation directly on the active ping-pong FBO (0 CPU readback)."""
        self._inactive_fbo().use()
        self._active_tex().use(location=0)
        self.prog_cam2d["u_tex"].value = 0
        self.prog_cam2d["u_res"].value = (float(self.width), float(self.height))
        self.prog_cam2d["u_zoom"].value = max(0.5, min(3.0, float(zoom)))
        self.prog_cam2d["u_pan_px"].value = (float(pan_x), float(pan_y))
        self.prog_cam2d["u_rot_rad"].value = math.radians(float(rot_deg))
        self.prog_cam2d["u_bg_col"].value = (bg_rgba[0] / 255.0, bg_rgba[1] / 255.0, bg_rgba[2] / 255.0, 1.0)
        self.vao_cam2d.render(self._moderngl.TRIANGLE_STRIP)
        self._swap()
        self.gpu_cam2d_drawn += 1

    def apply_film_post_gpu(self, grade: dict[str, Any], grain_seed: float = 0.0, cube_lut_path: str | None = None) -> None:
        """Run full film-grade post-process stack directly on the active ping-pong FBO (0 CPU readback)."""
        if not grade or not grade.get("enabled", True):
            return
        self._inactive_fbo().use()
        self._active_tex().use(location=0)
        self._bind_film_post_uniforms(grade, grain_seed=grain_seed, cube_lut_path=cube_lut_path)
        self.vao_grade.render(self._moderngl.TRIANGLE_STRIP)
        self._swap()
        self.gpu_film_posts_drawn += 1

    def apply_post_grade(self, img: "Image.Image", bloom: float = 0.0, vignette: float = 0.0, contrast: float = 1.0, saturation: float = 1.0, exposure: float = 0.0, **extra: Any) -> "Image.Image":
        self._upload_rgba(self._tex_ping, img)
        self._fbo_pong.use()
        self.ctx.clear(0.0, 0.0, 0.0, 0.0)
        self._tex_ping.use(location=0)
        grade = {"enabled": True, "bloom": bloom, "vignette": vignette, "contrast": contrast, "saturation": saturation, "exposure": exposure, **extra}
        self._bind_film_post_uniforms(grade, grain_seed=float(extra.get("grain_seed", 0.0)), cube_lut_path=extra.get("cube_lut_path"))
        self.vao_grade.render(self._moderngl.TRIANGLE_STRIP)
        return self._readback_rgba(self._fbo_pong)

    def apply_directional_motion_blur(self, img: "Image.Image", dx_px: float, dy_px: float, samples: int = 6) -> "Image.Image":
        self._upload_rgba(self._tex_ping, img)
        self._fbo_pong.use()
        self.ctx.clear(0.0, 0.0, 0.0, 0.0)
        self._tex_ping.use(location=0)
        self.prog_mblur["u_tex"].value = 0
        self.prog_mblur["u_dir"].value = (float(dx_px) / max(1.0, float(self.width)), float(dy_px) / max(1.0, float(self.height)))
        self.prog_mblur["u_samples"].value = int(max(1, min(16, samples)))
        self.vao_mblur.render(self._moderngl.TRIANGLE_STRIP)
        return self._readback_rgba(self._fbo_pong)

    def release(self) -> None:
        if self._closed:
            return
        self._closed = True
        for tex in list(getattr(self, "_layer_tex_cache", {}).values()):
            try:
                tex.release()
            except Exception:
                pass
        if hasattr(self, "_layer_tex_cache"):
            self._layer_tex_cache.clear()
        for ltex in list(getattr(self, "_tex_lut3d_cache", {}).values()):
            try:
                ltex.release()
            except Exception:
                pass
        if hasattr(self, "_tex_lut3d_cache"):
            self._tex_lut3d_cache.clear()
        if getattr(self, "_tex_lut3d_dummy", None) is not None:
            try:
                self._tex_lut3d_dummy.release()
            except Exception:
                pass
        for (tex, _, _) in list(getattr(self, "_sprite_tex_cache", {}).values()):
            try:
                tex.release()
            except Exception:
                pass
        if hasattr(self, "_sprite_tex_cache"):
            self._sprite_tex_cache.clear()
        for obj in (
            getattr(self, "_fbo_ping", None), getattr(self, "_fbo_pong", None),
            getattr(self, "_fbo_blur_a", None), getattr(self, "_fbo_blur_b", None), getattr(self, "_fbo_sil", None),
            getattr(self, "_tex_ping", None), getattr(self, "_tex_pong", None),
            getattr(self, "_tex_blur_a", None), getattr(self, "_tex_blur_b", None), getattr(self, "_tex_sil", None),
            getattr(self, "_tex_plate_rgb", None), getattr(self, "_tex_scratch_rgba", None), getattr(self, "_tex_dummy_mask", None), getattr(self, "_tex_dummy_clear", None),
            getattr(self, "vao_blit", None), getattr(self, "vao_grad", None), getattr(self, "vao_composite", None),
            getattr(self, "vao_sprite", None), getattr(self, "vao_blur", None), getattr(self, "vao_glass", None),
            getattr(self, "vao_grade", None), getattr(self, "vao_mblur", None),
            getattr(self, "prog_blit", None), getattr(self, "prog_grad", None), getattr(self, "prog_composite", None),
            getattr(self, "prog_sprite", None), getattr(self, "prog_blur", None), getattr(self, "prog_glass", None),
            getattr(self, "prog_grade", None), getattr(self, "prog_mblur", None),
            getattr(self, "vbo", None), getattr(self, "ctx", None),
        ):
            if obj is not None:
                try:
                    obj.release()
                except Exception:
                    pass

    def __enter__(self) -> "ModernGLCompositor":
        return self

    def __exit__(self, *_: Any) -> None:
        self.release()


def probe_compositor_capabilities(ffmpeg_bin: str | None = None) -> dict[str, Any]:
    ff = ffmpeg_bin or resolve_media_bin("ffmpeg", "STUDIO_FFMPEG", "/data/video-studio/bin/ffmpeg")
    nvenc = detect_nvenc_support(ff)
    gl_info: dict[str, Any] = {"available": False, "hardware_accelerated": False}
    try:
        with ModernGLCompositor(64, 64, require_gpu=False, preferred_backend="egl") as comp:
            gl_info = {"available": True, **comp.metadata()}
    except Exception as exc:
        gl_info = {"available": False, "hardware_accelerated": False, "error": str(exc)[:240]}
    return {"moderngl_compositor": gl_info, "nvenc": nvenc}


if __name__ == "__main__":
    import json
    print(json.dumps(probe_compositor_capabilities(), indent=2))
