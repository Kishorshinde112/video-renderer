"""Headless ModernGL renderer: PBR (GGX) with image-based lighting, shadow map, section caps for cutaways,
additive particle streaks, bloom, ACES tone mapping. CPU (llvmpipe) friendly: one key light, 4x MSAA, quarter-res bloom."""
import os, subprocess
import numpy as np
import moderngl

HERE = os.path.dirname(os.path.abspath(__file__))
FF = '/data/video-studio/bin/ffmpeg'

VS = """#version 330
uniform mat4 M; uniform mat4 VP; uniform mat4 LVP; uniform mat3 NM;
in vec3 in_pos; in vec3 in_nrm;
out vec3 wp; out vec3 wn; out vec4 lp; out vec3 op; out vec3 on;
void main(){ vec4 w=M*vec4(in_pos,1.0); wp=w.xyz; wn=normalize(NM*in_nrm); lp=LVP*w; op=in_pos; on=in_nrm; gl_Position=VP*w; }"""

FS = """#version 330
#define VARIANT
in vec3 wp; in vec3 wn; in vec4 lp; in vec3 op; in vec3 on;
out vec4 frag;
uniform vec3 camPos; uniform vec3 Ldir; uniform vec3 Lcol;
uniform vec3 L2dir; uniform vec3 L2col; uniform vec3 L3dir; uniform vec3 L3col;
uniform sampler2DShadow shadowMap; uniform sampler2D envSpec; uniform sampler2D envDiff; uniform float envInt; uniform float envYaw;
uniform vec3 baseColor; uniform float metallic; uniform float roughness; uniform vec3 emissive; uniform float opacity;
uniform sampler2D noiseTex; uniform float noiseAmt; uniform float texScale; uniform int brushed;
uniform int useAlbedo; uniform sampler2D albedoTex;
uniform int clipMode; uniform vec4 clipA; uniform vec4 clipB; uniform vec3 cutColor;
uniform float fadeR; uniform vec3 bgColor; uniform float highlight;
const float PI=3.14159265;
vec2 eq(vec3 d){ float c=cos(envYaw), s=sin(envYaw); d=vec3(c*d.x-s*d.z, d.y, s*d.x+c*d.z);
  return vec2(atan(d.z,d.x)/(2.0*PI)+0.5, acos(clamp(d.y,-1.0,1.0))/PI); }
vec3 tri(sampler2D t, vec3 p, vec3 n){ vec3 a=abs(n);   // single fetch: project along the dominant axis
  vec2 uv = (a.x>a.y && a.x>a.z) ? p.yz : (a.y>a.z ? p.zx : p.xy); return texture(t,uv*texScale).rgb; }
float shadow(vec3 N){ vec3 c=lp.xyz/lp.w*0.5+0.5; if(c.z>1.0||c.x<0.0||c.x>1.0||c.y<0.0||c.y>1.0) return 1.0;
  vec2 ts=1.0/vec2(textureSize(shadowMap,0)); float bias=0.0006+0.0018*(1.0-abs(dot(N,-Ldir))); float s=0.0;
  s+=texture(shadowMap,vec3(c.xy+vec2(-1.5,-0.5)*ts,c.z-bias)); s+=texture(shadowMap,vec3(c.xy+vec2(0.5,-1.5)*ts,c.z-bias));
  s+=texture(shadowMap,vec3(c.xy+vec2(1.5,0.5)*ts,c.z-bias)); s+=texture(shadowMap,vec3(c.xy+vec2(-0.5,1.5)*ts,c.z-bias));
  return s*0.25; }
void main(){
#ifdef CLIP
  bool cut=false;
  if(clipMode==1) cut = dot(clipA.xyz,wp) > clipA.w;
  if(clipMode==2) cut = dot(clipA.xyz,wp) > clipA.w && dot(clipB.xyz,wp) > clipB.w;
  if(cut) discard;
#endif
  vec3 V=normalize(camPos-wp);
  if(!gl_FrontFacing && clipMode>0){
    // section cap: flat engineering colour with a soft hatch so the cut reads as solid material
    frag=vec4(cutColor*0.85, 1.0); return; }
  vec3 N=length(wn)>1e-5 ? normalize(wn) : vec3(0.0,1.0,0.0); if(!gl_FrontFacing) N=-N;
  vec3 nz=tri(noiseTex, op, normalize(on));
  float rough=clamp(roughness*(1.0+noiseAmt*(nz.r-0.5)*1.4),0.035,1.0);
  if(brushed==1) rough=clamp(roughness*(0.55+0.9*nz.g),0.035,1.0);
  vec3 alb=baseColor*(1.0+noiseAmt*(nz.b-0.5)*0.6);
  if(useAlbedo==1) alb*=tri(albedoTex, op, normalize(on));
  vec3 F0=mix(vec3(0.04),alb,metallic);
  vec3 L=-Ldir; vec3 H=normalize(L+V);
  float NL=max(dot(N,L),0.0), NV=max(dot(N,V),1e-4), NH=max(dot(N,H),0.0), VH=max(dot(V,H),0.0);
  float a=rough*rough, a2=a*a, dd=NH*NH*(a2-1.0)+1.0, D=a2/(PI*dd*dd);
  float k=(rough+1.0)*(rough+1.0)/8.0, G=(NL/(NL*(1.0-k)+k))*(NV/(NV*(1.0-k)+k));
  vec3 F=F0+(1.0-F0)*pow(1.0-VH,5.0);
  vec3 spec=D*G*F/max(4.0*NL*NV,1e-4);
  vec3 kd=(1.0-F)*(1.0-metallic);
  float sh=shadow(N);
  vec3 direct=(kd*alb/PI+spec)*Lcol*NL*sh;
  // Secondary fill & rim lights for 3-point studio lighting
  vec3 L2=-normalize(L2dir); float NL2=max(dot(N,L2),0.0);
  vec3 H2=normalize(L2+V); float NH2=max(dot(N,H2),0.0);
  float dd2=NH2*NH2*(a2-1.0)+1.0; float D2=a2/(PI*dd2*dd2);
  direct += (kd*alb/PI + D2*G*F/max(4.0*NL2*NV,1e-4))*L2col*NL2;
  vec3 L3=-normalize(L3dir); float NL3=max(dot(N,L3),0.0);
  float rimTerm=pow(1.0-NV,2.5)*(0.25+0.75*NL3);
  direct += L3col*(rimTerm*mix(vec3(0.35),F0+0.25,metallic));
  vec3 R=reflect(-V,N);
  vec4 c0=vec4(-1.0,-0.0275,-0.572,0.022), c1=vec4(1.0,0.0425,1.04,-0.04);
  vec4 r=rough*c0+c1; float a004=min(r.x*r.x,exp2(-9.28*NV))*r.x+r.y; vec2 AB=vec2(-1.04,1.04)*a004+r.zw;
#ifdef CHEAP
  vec3 envS=vec3(0.0);
#else
  vec3 envS=min(textureLod(envSpec,eq(R),rough*6.0).rgb,vec3(2.5))*(F0*AB.x+AB.y);
#endif
  vec3 envD=texture(envDiff,eq(N)).rgb*alb*(1.0-metallic);
  float ao=mix(0.55,1.0,clamp(N.y*0.5+0.5,0.0,1.0))*mix(0.75,1.0,sh);
  vec3 col=direct+(envS+envD)*envInt*ao+emissive+highlight*vec3(1.0,0.55,0.15)*pow(1.0-NV,2.0);
  if(fadeR>0.0) col=mix(col,bgColor,smoothstep(fadeR*0.35,fadeR,length(wp.xz)));
  frag=vec4(col,opacity);
}"""

TECH_FS = """#version 330
#define VARIANT
in vec3 wp; in vec3 wn; in vec4 lp; in vec3 op; in vec3 on;
out vec4 frag;
uniform vec3 camPos; uniform vec3 Ldir; uniform vec3 baseColor; uniform float opacity; uniform vec3 emissive;
uniform int clipMode; uniform vec4 clipA; uniform vec4 clipB; uniform vec3 cutColor;
uniform float fadeR; uniform vec3 bgColor; uniform float highlight; uniform vec3 rimColor;
void main(){
#ifdef CLIP
  bool cut=false;
  if(clipMode==1) cut = dot(clipA.xyz,wp) > clipA.w;
  if(clipMode==2) cut = dot(clipA.xyz,wp) > clipA.w && dot(clipB.xyz,wp) > clipB.w;
  if(cut) discard;
#endif
  vec3 V=normalize(camPos-wp);
  if(!gl_FrontFacing && clipMode>0){ frag=vec4(cutColor,1.0); return; }
  vec3 N=length(wn)>1e-5 ? normalize(wn) : vec3(0.0,1.0,0.0); if(!gl_FrontFacing) N=-N;
  float d=dot(N,-Ldir);
  float l=0.40+0.40*smoothstep(-0.25,0.65,d)+0.18*max(N.y,0.0);
  float rim=pow(1.0-max(dot(N,V),0.0),3.0);
  vec3 col=baseColor*l+rimColor*rim*0.22+emissive+highlight*vec3(0.45,0.95,1.0)*(0.18+0.8*rim);
#ifdef GROUND
  vec2 a=wp.xz*2.0, b=wp.xz*0.5;
  vec2 ga=abs(fract(a+0.5)-0.5)/fwidth(a), gb=abs(fract(b+0.5)-0.5)/fwidth(b);
  float line=1.0-min(min(ga.x,ga.y),1.0), line2=1.0-min(min(gb.x,gb.y),1.0);
  col=baseColor+rimColor*(line*0.035+line2*0.09);
  col=mix(col,bgColor,smoothstep(fadeR*0.3,fadeR,length(wp.xz)));
#endif
  frag=vec4(col,opacity);
}"""

NORM_FS = """#version 330
#define VARIANT
in vec3 wp; in vec3 wn; in vec4 lp; in vec3 op; in vec3 on;
out vec4 frag; uniform int clipMode; uniform vec4 clipA; uniform vec4 clipB; uniform vec3 camPos;
void main(){
#ifdef CLIP
  bool cut=false;
  if(clipMode==1) cut = dot(clipA.xyz,wp) > clipA.w;
  if(clipMode==2) cut = dot(clipA.xyz,wp) > clipA.w && dot(clipB.xyz,wp) > clipB.w;
  if(cut) discard;
#endif
  vec3 N=length(wn)>1e-5 ? normalize(wn) : vec3(0.0,1.0,0.0);
  if(!gl_FrontFacing) N = clipMode>0 ? vec3(0.0) : -N;
  frag=vec4(N*0.5+0.5, length(camPos-wp)/30.0);
}"""

SHADOW_VS = """#version 330
uniform mat4 M; uniform mat4 LVP; in vec3 in_pos; in vec3 in_nrm; out vec3 wp;
void main(){ vec4 w=M*vec4(in_pos,1.0); wp=w.xyz; gl_Position=LVP*w; }"""
SHADOW_FS = """#version 330
#define VARIANT
in vec3 wp; uniform int clipMode; uniform vec4 clipA; uniform vec4 clipB;
void main(){ bool cut=false; if(clipMode==1) cut=dot(clipA.xyz,wp)>clipA.w;
  if(clipMode==2) cut=dot(clipA.xyz,wp)>clipA.w && dot(clipB.xyz,wp)>clipB.w; if(cut) discard; }"""

PART_VS = """#version 330
uniform mat4 VP; uniform float pscale; in vec3 in_pos; in vec4 in_col; in float in_size; out vec4 col;
void main(){ vec4 c=VP*vec4(in_pos,1.0); gl_Position=c; gl_PointSize=clamp(in_size*pscale/c.w,1.5,14.0); col=in_col; }"""
PART_FS = """#version 330
in vec4 col; out vec4 frag;
void main(){ vec2 d=gl_PointCoord*2.0-1.0; float r=dot(d,d); if(r>1.0) discard; float a=exp(-r*2.6)*col.a; frag=vec4(col.rgb*a,a); }"""

QUAD_VS = """#version 330
in vec2 in_pos; out vec2 uv; void main(){ uv=in_pos*0.5+0.5; gl_Position=vec4(in_pos,0.0,1.0); }"""
BG_FS = """#version 330
in vec2 uv; out vec4 frag; uniform vec3 top; uniform vec3 bottom; uniform vec2 aspect;
void main(){ vec2 p=(uv-vec2(0.5,0.42))*aspect; float g=clamp(length(p)*1.15,0.0,1.0);
  frag=vec4(mix(top,bottom,g*g),1.0); }"""
BRIGHT_FS = """#version 330
in vec2 uv; out vec4 frag; uniform sampler2D src; uniform float thresh;
void main(){ vec3 c=texture(src,uv).rgb; if(any(isnan(c))||any(isinf(c))) c=vec3(0.0); c=min(c,vec3(30.0)); float l=max(max(c.r,c.g),c.b); frag=vec4(c*smoothstep(thresh,thresh*2.2,l),1.0); }"""
BLUR_FS = """#version 330
in vec2 uv; out vec4 frag; uniform sampler2D src; uniform vec2 dir;
void main(){ vec2 t=dir/vec2(textureSize(src,0)); vec3 c=texture(src,uv).rgb*0.227;
  c+=(texture(src,uv+t*1.384).rgb+texture(src,uv-t*1.384).rgb)*0.316; c+=(texture(src,uv+t*3.230).rgb+texture(src,uv-t*3.230).rgb)*0.070;
  frag=vec4(c,1.0); }"""
POST_FS = """#version 330
in vec2 uv; out vec4 frag; uniform sampler2D hdr; uniform sampler2D bloom; uniform float exposure; uniform float bloomAmt;
uniform float vignette; uniform float grain; uniform float seed; uniform vec2 res;
uniform sampler2D nrmTex; uniform int edges; uniform vec3 lineCol; uniform float lineAmt;
uniform sampler2D depthTex; uniform int dofEnabled; uniform float focusDist; uniform float dofStrength; uniform float nearP; uniform float farP;
float linearDepth(float d){ float z=d*2.0-1.0; return (2.0*nearP*farP)/max(1e-4, farP+nearP-z*(farP-nearP)); }
vec3 sampleDof(vec2 tc){
  vec3 base=texture(hdr,tc).rgb;
  if(dofEnabled==0 || dofStrength<=0.001) return base;
  float dist=linearDepth(texture(depthTex,tc).r);
  float coc=clamp(abs(dist-focusDist)/max(0.5,focusDist)*dofStrength*10.0, 0.0, 10.0);
  if(coc<0.35) return base;
  vec2 px=coc/res;
  vec3 acc=base; float ws=1.0;
  vec2 taps[8]=vec2[8](vec2(1,0),vec2(-1,0),vec2(0,1),vec2(0,-1),vec2(0.7,0.7),vec2(-0.7,0.7),vec2(0.7,-0.7),vec2(-0.7,-0.7));
  for(int i=0;i<8;i++){ acc+=texture(hdr,clamp(tc+taps[i]*px,0.0,1.0)).rgb; ws+=1.0; }
  return acc/ws;
}
float edge(){ vec2 t=1.0/res; vec4 c=texture(nrmTex,uv); float e=0.0;
  vec2 o[4]=vec2[4](vec2(t.x,0.0),vec2(-t.x,0.0),vec2(0.0,t.y),vec2(0.0,-t.y));
  for(int i=0;i<4;i++){ vec4 n=texture(nrmTex,uv+o[i]);
    e=max(e,smoothstep(0.22,0.5,length(n.xyz-c.xyz)));
    e=max(e,smoothstep(0.025,0.07,abs(n.w-c.w)/max(min(n.w,c.w),0.01))); }
  return e; }
vec3 aces(vec3 x){ return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14),0.0,1.0); }
float hash(vec2 p){ return fract(sin(dot(p,vec2(12.9898,78.233))+seed)*43758.5453); }
void main(){ vec3 c=sampleDof(uv)+texture(bloom,uv).rgb*bloomAmt; if(any(isnan(c))||any(isinf(c))) c=vec3(0.0); c=aces(c*exposure);
  if(edges==1) c=mix(c,lineCol,edge()*lineAmt);
  vec2 p=uv-0.5; c*=1.0-vignette*dot(p,p)*1.6; c=pow(c,vec3(1.0/2.2)); c+= (hash(uv*res)-0.5)*grain; frag=vec4(c,1.0); }"""


def perspective(fov_deg, aspect, near=0.05, far=100.0):
    f = 1.0 / np.tan(np.radians(fov_deg) / 2)
    M = np.zeros((4, 4)); M[0, 0] = f / aspect; M[1, 1] = f; M[2, 2] = (far + near) / (near - far); M[2, 3] = 2 * far * near / (near - far); M[3, 2] = -1
    return M


def ortho(l, r, b, t, n, f):
    M = np.eye(4); M[0, 0] = 2 / (r - l); M[1, 1] = 2 / (t - b); M[2, 2] = -2 / (f - n)
    M[0, 3] = -(r + l) / (r - l); M[1, 3] = -(t + b) / (t - b); M[2, 3] = -(f + n) / (f - n)
    return M


def look_at(eye, target, up=(0, 1, 0)):
    eye, target, up = map(lambda v: np.asarray(v, float), (eye, target, up))
    f = target - eye; f /= np.linalg.norm(f)
    s = np.cross(f, up); s /= np.linalg.norm(s)
    u = np.cross(s, f)
    M = np.eye(4); M[0, :3] = s; M[1, :3] = u; M[2, :3] = -f
    M[:3, 3] = -M[:3, :3] @ eye
    return M


def rot(axis, ang):
    axis = np.asarray(axis, float); axis /= np.linalg.norm(axis)
    x, y, z = axis; c, s = np.cos(ang), np.sin(ang); C = 1 - c
    M = np.eye(4)
    M[:3, :3] = [[c + x * x * C, x * y * C - z * s, x * z * C + y * s], [y * x * C + z * s, c + y * y * C, y * z * C - x * s], [z * x * C - y * s, z * y * C + x * s, c + z * z * C]]
    return M


def euler(deg):
    a = np.radians(deg)
    return rot((0, 1, 0), a[1]) @ rot((1, 0, 0), a[0]) @ rot((0, 0, 1), a[2])


def trans(v):
    M = np.eye(4); M[:3, 3] = v; return M


def mat_bytes(M):
    return np.asarray(M, 'f4').T.tobytes()


def load_hdr(path):
    head = open(path, 'rb').read(4096)
    import re
    m = re.search(rb'-Y (\d+) \+X (\d+)', head)
    h, w = int(m.group(1)), int(m.group(2))
    raw = subprocess.run([FF, '-v', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'gbrpf32le', '-'], check=True, capture_output=True).stdout
    g, b, r = np.frombuffer(raw, 'f4').reshape(3, h, w)
    return np.stack([r, g, b], -1)


def blur_equirect(img, out_w=64, passes=6):
    h, w, _ = img.shape
    f = w // out_w
    small = img[: h - h % f, : w - w % f].reshape(h // f, f, w // f, f, 3).mean((1, 3))
    for _ in range(passes):
        small = (np.roll(small, 1, 1) + small * 2 + np.roll(small, -1, 1)) / 4
        small = (np.vstack([small[:1], small[:-1]]) + small * 2 + np.vstack([small[1:], small[-1:]])) / 4
    return small.astype('f4')


def noise_texture(size=512, seed=7):
    """Tileable value noise: R fine speckle, G brushed streaks, B large blotches."""
    rng = np.random.default_rng(seed)

    def octave(cells, shape=None):
        g = rng.random(shape or (cells, cells))
        reps = (size // g.shape[0], size // g.shape[1])
        up = np.kron(g, np.ones(reps))
        for ax in (0, 1):
            k = reps[ax]
            for _ in range(2):
                up = (np.roll(up, k // 2, ax) + up) / 2
        return up
    r = sum(octave(c) * w for c, w in ((64, .5), (128, .3), (256, .2)))
    gch = sum(octave(0, (rws, 8)) * w for rws, w in ((256, .6), (512, .4)))   # fine along one axis: brushed streaks
    b = sum(octave(c) * w for c, w in ((4, .5), (8, .3), (16, .2)))
    img = np.stack([r, gch, b], -1)
    img = (img - img.min((0, 1))) / (img.max((0, 1)) - img.min((0, 1)))
    return (img * 255).astype('u1')


MATERIALS = {
    'painted_blue': dict(baseColor=(0.05, 0.22, 0.42), metallic=0.0, roughness=0.46, noiseAmt=0.35, texScale=1.6),
    'painted_red': dict(baseColor=(0.55, 0.06, 0.04), metallic=0.0, roughness=0.36, noiseAmt=0.35, texScale=1.6),
    'painted_gray': dict(baseColor=(0.16, 0.17, 0.18), metallic=0.0, roughness=0.5, noiseAmt=0.4, texScale=1.6),
    'painted_yellow': dict(baseColor=(0.75, 0.48, 0.03), metallic=0.0, roughness=0.4, noiseAmt=0.3, texScale=1.6),
    'cast_iron': dict(baseColor=(0.32, 0.31, 0.30), metallic=0.85, roughness=0.62, noiseAmt=0.9, texScale=3.0),
    'steel': dict(baseColor=(0.78, 0.78, 0.80), metallic=1.0, roughness=0.22, noiseAmt=0.3, texScale=2.0, brushed=1),
    'brushed_steel': dict(baseColor=(0.72, 0.73, 0.75), metallic=1.0, roughness=0.32, noiseAmt=0.5, texScale=1.2, brushed=1),
    'chrome': dict(baseColor=(0.95, 0.95, 0.96), metallic=1.0, roughness=0.06, noiseAmt=0.05, texScale=2.0),
    'bronze': dict(baseColor=(0.62, 0.40, 0.21), metallic=1.0, roughness=0.36, noiseAmt=0.5, texScale=2.5),
    'copper': dict(baseColor=(0.95, 0.55, 0.38), metallic=1.0, roughness=0.25, noiseAmt=0.35, texScale=2.5),
    'aluminium': dict(baseColor=(0.91, 0.92, 0.92), metallic=1.0, roughness=0.35, noiseAmt=0.4, texScale=1.5, brushed=1),
    'rubber': dict(baseColor=(0.03, 0.03, 0.03), metallic=0.0, roughness=0.85, noiseAmt=0.3, texScale=4.0),
    'plastic_white': dict(baseColor=(0.85, 0.85, 0.83), metallic=0.0, roughness=0.3, noiseAmt=0.1, texScale=2.0),
    'plastic_black': dict(baseColor=(0.04, 0.04, 0.045), metallic=0.0, roughness=0.35, noiseAmt=0.1, texScale=2.0),
    'concrete': dict(baseColor=(0.45, 0.44, 0.42), metallic=0.0, roughness=0.9, noiseAmt=1.0, texScale=0.8),
    'floor': dict(baseColor=(0.10, 0.105, 0.11), metallic=0.0, roughness=0.55, noiseAmt=0.6, texScale=0.6),
}


class Mesh:
    def __init__(self, ctx, progs, mesh):
        p, n, t = mesh
        self.vbo = ctx.buffer(np.hstack([p, n]).astype('f4').tobytes())
        self.ibo = ctx.buffer(t.astype('u4').tobytes())
        self.vaos = {k: ctx.vertex_array(pr, [(self.vbo, '3f 3f', 'in_pos', 'in_nrm') if 'in_nrm' in pr else (self.vbo, '3f 12x', 'in_pos')], self.ibo)
                     for k, pr in progs.items()}
        self.bounds = (p.min(0), p.max(0))


class Renderer:
    def __init__(self, W, H, msaa=4, shadow=2048, env=None, env_intensity=1.0, bloom=0.55, exposure=1.0, style='realistic'):
        self.style = style
        self.W, self.H = W, H
        self.ctx = ctx = moderngl.create_standalone_context()
        ctx.enable(moderngl.DEPTH_TEST | moderngl.PROGRAM_POINT_SIZE)
        self.progs = {k: ctx.program(vertex_shader=VS, fragment_shader=FS.replace('#define VARIANT', d))
                      for k, d in (('clip', '#define CLIP'), ('solid', ''), ('cheap', '#define CHEAP'))}
        for k, d in (('tclip', '#define CLIP'), ('tsolid', ''), ('tground', '#define GROUND')):
            self.progs[k] = ctx.program(vertex_shader=VS, fragment_shader=TECH_FS.replace('#define VARIANT', d))
        for k, d in (('nclip', '#define CLIP'), ('nsolid', '')):
            self.progs[k] = ctx.program(vertex_shader=VS, fragment_shader=NORM_FS.replace('#define VARIANT', d))
        self.prog = self.progs['clip']
        self.sprog = ctx.program(vertex_shader=SHADOW_VS, fragment_shader=SHADOW_FS)
        self.pprog = ctx.program(vertex_shader=PART_VS, fragment_shader=PART_FS)
        q = lambda fs: ctx.program(vertex_shader=QUAD_VS, fragment_shader=fs)
        self.bgprog, self.brprog, self.blprog, self.poprog = q(BG_FS), q(BRIGHT_FS), q(BLUR_FS), q(POST_FS)
        quad = ctx.buffer(np.array([-1, -1, 1, -1, -1, 1, 1, 1], 'f4').tobytes())
        self.quads = {k: ctx.vertex_array(p, [(quad, '2f', 'in_pos')]) for k, p in
                      (('bg', self.bgprog), ('br', self.brprog), ('bl', self.blprog), ('po', self.poprog))}
        # targets
        samples = min(msaa, ctx.max_samples)
        self.ms_col = ctx.renderbuffer((W, H), 4, samples=samples, dtype='f2')
        self.ms_dep = ctx.depth_renderbuffer((W, H), samples=samples)
        self.ms = ctx.framebuffer([self.ms_col], self.ms_dep)
        self.hdr_tex = ctx.texture((W, H), 4, dtype='f2'); self.hdr_tex.filter = (moderngl.LINEAR, moderngl.LINEAR)
        self.res_dep = ctx.depth_texture((W, H)); self.res_dep.compare_func = ''; self.res_dep.filter = (moderngl.NEAREST, moderngl.NEAREST)
        self.res = ctx.framebuffer([self.hdr_tex], self.res_dep)
        self.nrm_tex = ctx.texture((W, H), 4, dtype='f2'); self.nrm_tex.filter = (moderngl.NEAREST, moderngl.NEAREST)
        self.nfbo = ctx.framebuffer([self.nrm_tex], ctx.depth_renderbuffer((W, H)))
        self.rim_col, self.line_col = (0.30, 0.80, 0.90), (0.55, 0.92, 1.0)
        bw, bh = max(8, W // 4), max(8, H // 4)
        self.bt = [ctx.texture((bw, bh), 4, dtype='f2') for _ in range(2)]
        for t in self.bt:
            t.filter = (moderngl.LINEAR, moderngl.LINEAR); t.repeat_x = t.repeat_y = False
        self.bf = [ctx.framebuffer([t]) for t in self.bt]
        self.out_tex = ctx.renderbuffer((W, H), 3)
        self.out = ctx.framebuffer([self.out_tex])
        self.sm = ctx.depth_texture((shadow, shadow)); self.sm.compare_func = '<='
        self.sm.filter = (moderngl.LINEAR, moderngl.LINEAR)
        self.sfbo = ctx.framebuffer(depth_attachment=self.sm)
        # textures
        nz = noise_texture()
        self.noise = ctx.texture((nz.shape[1], nz.shape[0]), 3, nz.tobytes()); self.noise.build_mipmaps()
        self.noise.filter = (moderngl.LINEAR_MIPMAP_LINEAR, moderngl.LINEAR)
        env = env or os.path.join(HERE, 'env', 'studio.hdr')
        img = load_hdr(env)
        while img.shape[1] > 512:   # smaller env map: cheaper trilinear lookups on CPU, reflections stay soft anyway
            img = img[: img.shape[0] // 2 * 2, : img.shape[1] // 2 * 2].reshape(img.shape[0] // 2, 2, img.shape[1] // 2, 2, 3).mean((1, 3))
        self.env = ctx.texture((img.shape[1], img.shape[0]), 3, img[::-1].astype('f4').tobytes(), dtype='f4')
        self.env.build_mipmaps(); self.env.filter = (moderngl.LINEAR_MIPMAP_LINEAR, moderngl.LINEAR)
        d = blur_equirect(img)
        self.envd = ctx.texture((d.shape[1], d.shape[0]), 3, d[::-1].tobytes(), dtype='f4'); self.envd.filter = (moderngl.LINEAR, moderngl.LINEAR)
        self.white = ctx.texture((1, 1), 3, bytes([255, 255, 255]))
        self.albedo_cache = {}
        self.env_int, self.bloom, self.exposure = env_intensity, bloom, exposure
        self.meshes = []
        self.particles = None
        self.light_dir = np.array([-0.45, -0.85, -0.35]); self.light_dir /= np.linalg.norm(self.light_dir)
        self.light_col = np.array([3.2, 3.05, 2.85])
        self.fill_dir = np.array([0.75, -0.30, 0.55]); self.fill_dir /= np.linalg.norm(self.fill_dir)
        self.fill_col = np.array([0.45, 0.60, 0.80])
        self.rim2_dir = np.array([0.25, -0.35, -0.90]); self.rim2_dir /= np.linalg.norm(self.rim2_dir)
        self.rim2_col = np.array([0.90, 1.05, 1.25])
        self.bg_top, self.bg_bottom = (0.075, 0.082, 0.095), (0.022, 0.024, 0.029)
        self.fade_col = (0.035, 0.038, 0.045)

    def set_sky(self, bg_top, bg_bottom, fade_col, light_dir, light_col, env_int=None):
        self.bg_top = tuple(bg_top)
        self.bg_bottom = tuple(bg_bottom)
        self.fade_col = tuple(fade_col)
        ld = np.asarray(light_dir, float)
        ln = np.linalg.norm(ld)
        self.light_dir = ld / ln if ln > 1e-6 else np.array([-0.45, -0.85, -0.35])
        self.light_col = np.asarray(light_col, float)
        if env_int is not None:
            self.env_int = float(env_int)

    def mesh(self, m):
        return Mesh(self.ctx, {**self.progs, 'shadow': self.sprog}, m)

    def albedo(self, path):
        if path not in self.albedo_cache:
            from PIL import Image
            im = Image.open(path).convert('RGB')
            t = self.ctx.texture(im.size, 3, im.tobytes()); t.build_mipmaps(); t.filter = (moderngl.LINEAR_MIPMAP_LINEAR, moderngl.LINEAR)
            self.albedo_cache[path] = t
        return self.albedo_cache[path]

    def _set(self, prog, **kw):
        for k, v in kw.items():
            if k in prog:
                if isinstance(v, (bytes, bytearray)):
                    prog[k].write(v)
                else:
                    prog[k].value = tuple(v) if isinstance(v, (list, tuple, np.ndarray)) else v

    def shadow_matrix(self, center=(0, 0, 0), extent=5.0):
        c = np.asarray(center, float)
        eye = c - self.light_dir * extent * 2
        return ortho(-extent, extent, -extent, extent, 0.1, extent * 4) @ look_at(eye, c, up=(0, 0, 1) if abs(self.light_dir[1]) > 0.99 else (0, 1, 0))

    def render(self, items, cam_pos, cam_target, fov, particles=None, shadow_center=(0, 0, 0), shadow_extent=5.0, seed=0.0, grain=0.012, vignette=0.55, projection='perspective', ortho_scale=2.8, dof=None):
        """items: list of dicts {mesh, M, mat, clip:(mode, A, B), cut_color, fade, highlight, opacity}"""
        ctx, W, H = self.ctx, self.W, self.H
        V = look_at(cam_pos, cam_target)
        asp = W / H
        P = ortho(-ortho_scale * asp, ortho_scale * asp, -ortho_scale, ortho_scale, 0.05, 100.0) if projection == 'orthographic' else perspective(fov, asp)
        VP = P @ V
        LVP = self.shadow_matrix(shadow_center, shadow_extent)
        import time as _t
        prof = os.environ.get('E3D_PROF'); marks = [_t.time()]
        mark = (lambda: (ctx.finish(), marks.append(_t.time()))) if prof else (lambda: None)
        tech = self.style == 'technical'
        # shadow pass (realistic only)
        self.sfbo.use(); self.sfbo.clear(depth=1.0); ctx.enable(moderngl.DEPTH_TEST); ctx.disable(moderngl.BLEND)
        self._set(self.sprog, LVP=mat_bytes(LVP))
        for it in ([] if tech else items):
            if it.get('cast', True) and it.get('opacity', 1.0) > 0.5:
                mode, A, B = it.get('clip') or (0, (0, 0, 0, 0), (0, 0, 0, 0))
                self._set(self.sprog, M=mat_bytes(it['M']), clipMode=mode, clipA=A, clipB=B)
                it['mesh'].vaos['shadow'].render()
        mark()
        # main pass
        self.ms.use(); self.ms.clear(0, 0, 0, 1, depth=1.0)
        ctx.disable(moderngl.DEPTH_TEST)
        self._set(self.bgprog, top=self.bg_top, bottom=self.bg_bottom, aspect=(W / H, 1.0)); self.quads['bg'].render(moderngl.TRIANGLE_STRIP)
        ctx.enable(moderngl.DEPTH_TEST)
        self.sm.use(0); self.env.use(1); self.envd.use(2); self.noise.use(3)
        for pr in self.progs.values():
            self._set(pr, VP=mat_bytes(VP), LVP=mat_bytes(LVP), camPos=cam_pos, Ldir=self.light_dir, Lcol=self.light_col, L2dir=self.fill_dir, L2col=self.fill_col, L3dir=self.rim2_dir, L3col=self.rim2_col,
                      shadowMap=0, envSpec=1, envDiff=2, noiseTex=3, albedoTex=4, envInt=self.env_int, envYaw=0.6, bgColor=self.fade_col,
                      rimColor=self.rim_col)
        cam = np.asarray(cam_pos, float)
        def dist(it):   # front-to-back so early depth testing skips hidden fragments; the floor goes last
            if it.get('fade'):
                return 1e9
            c = it['M'][:3, :3] @ ((it['mesh'].bounds[0] + it['mesh'].bounds[1]) / 2) + it['M'][:3, 3]
            return float(np.linalg.norm(c - cam))
        opaque = sorted([i for i in items if i.get('opacity', 1.0) >= 0.999], key=dist)
        trans_ = [i for i in items if i.get('opacity', 1.0) < 0.999 and i.get('opacity', 1.0) > 0.003]
        for group, blend in ((opaque, False), (trans_, True)):
            if blend:
                ctx.enable(moderngl.BLEND); ctx.blend_func = moderngl.SRC_ALPHA, moderngl.ONE_MINUS_SRC_ALPHA
            for it in group:
                M = it['M']; mat = dict(MATERIALS.get(it.get('mat', 'steel'), MATERIALS['steel'])); mat.update(it.get('mat_over', {}))
                mode, A, B = it.get('clip') or (0, (0, 0, 0, 0), (0, 0, 0, 0))
                key = 'clip' if mode else ('cheap' if it.get('fade') else 'solid')
                if tech:
                    key = 't' + {'clip': 'clip', 'cheap': 'ground', 'solid': 'solid'}[key]
                self.prog = self.progs[key]
                tex = it.get('albedo')
                if tex:
                    self.albedo(tex).use(4)
                else:
                    self.white.use(4)
                self._set(self.prog, M=mat_bytes(M), NM=np.linalg.inv(M[:3, :3]).T.astype('f4').T.tobytes(),
                          baseColor=mat['baseColor'], metallic=mat['metallic'], roughness=mat['roughness'], noiseAmt=mat.get('noiseAmt', 0.3),
                          texScale=mat.get('texScale', 1.5), brushed=mat.get('brushed', 0), useAlbedo=1 if tex else 0,
                          emissive=it.get('emissive', (0, 0, 0)), opacity=it.get('opacity', 1.0), clipMode=mode, clipA=A, clipB=B,
                          cutColor=it.get('cut_color', (0.78, 0.25, 0.12)), fadeR=it.get('fade', 0.0), highlight=it.get('highlight', 0.0))
                it['mesh'].vaos[key].render()
            ctx.disable(moderngl.BLEND)
        mark()
        if particles is not None and len(particles[0]):
            pos, col, size = particles
            data = np.hstack([pos, col, size[:, None]]).astype('f4').tobytes()
            if self.particles is None or self.particles[0].size < len(data):
                buf = self.ctx.buffer(reserve=max(len(data), 1 << 20) * 2)
                self.particles = (buf, self.ctx.vertex_array(self.pprog, [(buf, '3f 4f 1f', 'in_pos', 'in_col', 'in_size')]))
            buf, vao = self.particles
            buf.write(data)
            ctx.enable(moderngl.BLEND); ctx.blend_func = moderngl.ONE, moderngl.ONE; ctx.depth_mask = False
            self._set(self.pprog, VP=mat_bytes(VP), pscale=H / (2 * np.tan(np.radians(fov) / 2)))
            vao.render(moderngl.POINTS, vertices=len(pos))
            ctx.depth_mask = True; ctx.disable(moderngl.BLEND)
        mark()
        # resolve + bloom + post
        ctx.copy_framebuffer(self.res, self.ms)
        mark()
        if tech:   # normal/depth pass for edge lines (no floor: object silhouettes against it get outlined)
            self.nfbo.use(); self.nfbo.clear(0.5, 0.5, 0.5, 1.0, depth=1.0); ctx.enable(moderngl.DEPTH_TEST)
            for pr in (self.progs['nclip'], self.progs['nsolid']):
                self._set(pr, VP=mat_bytes(VP), camPos=cam_pos)
            for it in opaque:
                if it.get('fade'):
                    continue
                mode, A, B = it.get('clip') or (0, (0, 0, 0, 0), (0, 0, 0, 0))
                key = 'nclip' if mode else 'nsolid'
                self._set(self.progs[key], M=mat_bytes(it['M']), NM=np.linalg.inv(it['M'][:3, :3]).T.astype('f4').T.tobytes(), clipMode=mode, clipA=A, clipB=B)
                it['mesh'].vaos[key].render()
        ctx.disable(moderngl.DEPTH_TEST)
        self.bf[0].use(); self.hdr_tex.use(0); self._set(self.brprog, src=0, thresh=1.0); self.quads['br'].render(moderngl.TRIANGLE_STRIP)
        for _ in range(2):
            self.bf[1].use(); self.bt[0].use(0); self._set(self.blprog, src=0, dir=(1.0, 0.0)); self.quads['bl'].render(moderngl.TRIANGLE_STRIP)
            self.bf[0].use(); self.bt[1].use(0); self._set(self.blprog, src=0, dir=(0.0, 1.0)); self.quads['bl'].render(moderngl.TRIANGLE_STRIP)
        dof_d = dof or {}
        dof_on = 1 if (dof_d.get('enabled') and float(dof_d.get('strength', 0.0)) > 0.001 and projection != 'orthographic') else 0
        self.out.use(); self.hdr_tex.use(0); self.bt[0].use(1); self.nrm_tex.use(2); self.res_dep.use(3)
        self._set(self.poprog, hdr=0, bloom=1, nrmTex=2, depthTex=3, edges=1 if tech else 0, lineCol=self.line_col, lineAmt=0.85,
                  dofEnabled=dof_on, focusDist=float(dof_d.get('focus_distance', 5.0)), dofStrength=float(dof_d.get('strength', 0.6)), nearP=0.05, farP=100.0,
                  exposure=self.exposure, bloomAmt=self.bloom, vignette=vignette, grain=0.0 if tech else grain, seed=float(seed), res=(W, H))
        self.quads['po'].render(moderngl.TRIANGLE_STRIP)
        ctx.enable(moderngl.DEPTH_TEST)
        self.VP = VP
        mark(); data = self.out.read(components=3); mark()
        if prof:
            d = np.diff(marks) * 1000
            self.prof = getattr(self, 'prof', np.zeros(len(d))) + d
            self.nprof = getattr(self, 'nprof', 0) + 1
            if self.nprof % 25 == 0:
                print('ms shadow/main/particles/resolve/bloom+post/read:', ' '.join(f'{x:.0f}' for x in self.prof / self.nprof), flush=True)
        return data

    def project(self, pts):
        """World points -> pixel coords (x right, y down), depth-tested visibility against the last frame."""
        pts = np.asarray(pts, float).reshape(-1, 3)
        c = (self.VP @ np.c_[pts, np.ones(len(pts))].T).T
        out = []
        for p, w in zip(c, c[:, 3]):
            if w <= 1e-6:
                out.append((None, None, False)); continue
            ndc = p[:3] / w
            x = (ndc[0] * 0.5 + 0.5) * self.W; y = (1 - (ndc[1] * 0.5 + 0.5)) * self.H
            vis = -1 <= ndc[0] <= 1 and -1 <= ndc[1] <= 1
            if vis:
                ix, iy = int(min(self.W - 1, max(0, x))), int(min(self.H - 1, max(0, self.H - 1 - y)))
                d = np.frombuffer(self.res.read(viewport=(ix, iy, 1, 1), attachment=-1, dtype='f4'), 'f4')[0]
                zbuf = d * 2 - 1
                vis = ndc[2] <= zbuf + 0.004
            out.append((float(x), float(y), bool(vis)))
        return out


class Encoder:
    def __init__(self, path, W, H, fps=25, crf=14, preset='medium'):
        self.p = subprocess.Popen([FF, '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(fps), '-i', '-',
                                   '-vf', 'vflip', '-c:v', 'libx264', '-preset', preset, '-crf', str(crf), '-g', str(fps), '-keyint_min', str(fps), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path],
                                  stdin=subprocess.PIPE)

    def write(self, b):
        self.p.stdin.write(b)

    def close(self):
        self.p.stdin.close()
        if self.p.wait() != 0:
            raise RuntimeError('ffmpeg encode failed')
