// GPU arithmetic and raymarch kernels. Keep workload tuning separate from lifecycle code.

export const computeWGSL = `struct Params { iterations: u32, elementCount: u32, seed: f32, offset: u32 }
@group(0) @binding(0) var<storage, read_write> values: array<f32>;
@group(0) @binding(1) var<uniform> params: Params;
@group(0) @binding(2) var workloadTexture: texture_2d<f32>;
@group(0) @binding(3) var workloadSampler: sampler;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = id.x + params.offset;
  if (i >= params.elementCount) { return; }
  var x = values[i] + params.seed + f32(i & 1023u) * 0.000001;
  var v = vec4<f32>(x, x * 0.73 + 0.1, x * 1.13 + 0.2, x * 0.37 + 0.3);
  var a = v * 0.17; var b = v * 0.23; var c = v * 0.31; var d = v * 0.37;
  var e = v * 0.41; var f = v * 0.43; var g = v * 0.47; var h = v * 0.53;
  for (var j = 0u; j < 512u; j++) {
    if (j >= params.iterations) { break; }
    // Independent arithmetic chains add ALU work without extra storage traffic.
    a = a * 0.99991 + vec4<f32>(0.00011,0.00012,0.00013,0.00014);
    b = b * 0.99987 + vec4<f32>(0.00015,0.00016,0.00017,0.00018);
    c = c * 0.99983 + vec4<f32>(0.00019,0.00020,0.00021,0.00022);
    d = d * 0.99979 + vec4<f32>(0.00023,0.00024,0.00025,0.00026);
    e = e * 0.99977 + vec4<f32>(0.00027,0.00028,0.00029,0.00030);
    f = f * 0.99973 + vec4<f32>(0.00031,0.00032,0.00033,0.00034);
    g = g * 0.99971 + vec4<f32>(0.00035,0.00036,0.00037,0.00038);
    h = h * 0.99967 + vec4<f32>(0.00039,0.00040,0.00041,0.00042);
    // Mix in the changing sample on all eight lanes without another buffer read.
    let delta = v * 0.00001;
    let gain = vec4<f32>(0.99999);
    a = fma(a, gain, delta.xyzw);
    b = fma(b, gain, delta.yzwx);
    c = fma(c, gain, delta.zwxy);
    d = fma(d, gain, delta.wxyz);
    e = fma(e, gain, delta.wzyx);
    f = fma(f, gain, delta.zyxw);
    g = fma(g, gain, delta.yxwz);
    h = fma(h, gain, delta.xwzy);
    // Consume the raymarch output on the GPU; never read it back to the CPU.
    if((j & 63u) == 0u) { v += textureSampleLevel(workloadTexture, workloadSampler, fract(v.xy * 0.5 + 0.5), 0.0) * 0.001; }
    v = sin(v.yzwx + v * vec4<f32>(0.71, 0.83, 0.97, 1.07));
    v = cos(v * v.wxyz + vec4<f32>(0.13, 0.17, 0.19, 0.23)) + sqrt(abs(v) + vec4<f32>(0.0001));
    let projection = dot(v, vec4<f32>(0.21, 0.27, 0.31, 0.37));
    v = fract(v + projection * 0.019 + f32(j) * 0.000013) * 2.0 - 1.0;
  }
  values[i] = dot(v + (a+b+c+d+e+f+g+h)*0.001, vec4<f32>(0.19, 0.23, 0.29, 0.31));
}`;

export const renderWGSL = `struct Params { resolution: vec2<f32>, time: f32, raySteps: u32, fractalIterations: u32, pad0: u32, pad1: u32, pad2: u32 }
@group(0) @binding(0) var<uniform> params: Params;
struct VertexOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> }
@vertex fn vs(@builtin(vertex_index) i: u32) -> VertexOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0,-1.0), vec2(3.0,-1.0), vec2(-1.0,3.0));
  var out: VertexOut; out.pos = vec4(p[i], 0.0, 1.0); out.uv = p[i] * 0.5 + 0.5; return out;
}
fn mapScene(point: vec3<f32>) -> f32 {
  var z = point;
  var scale = 1.0;
  for (var i = 0u; i < 16u; i++) {
    if (i >= params.fractalIterations) { break; }
    z = abs(z) / max(dot(z,z), 0.12) - vec3(0.76, 0.72, 0.86);
    let rotated = mat2x2<f32>(cos(params.time*.09),-sin(params.time*.09),sin(params.time*.09),cos(params.time*.09)) * z.xy;
    z = vec3<f32>(rotated, z.z);
    scale *= 1.18;
  }
  let fractal = length(z) / scale - 0.025;
  let sphere = length(point - vec3(0.0,0.0,2.8)) - 1.15;
  return max(fractal, sphere * 0.32);
}
@fragment fn fs(in: VertexOut) -> @location(0) vec4<f32> {
  let aspect = params.resolution.x / max(params.resolution.y, 1.0);
  var uv = (in.uv * 2.0 - 1.0) * vec2(aspect, 1.0);
  let ro = vec3(0.0, 0.0, -3.3);
  let rd = normalize(vec3(uv, 1.55));
  var travel = 0.0; var glow = 0.0; var hit = 0.0;
  for (var i = 0u; i < 192u; i++) {
    if (i >= params.raySteps) { break; }
    let p = ro + rd * travel;
    let d = mapScene(p);
    glow += exp(-abs(d) * 22.0) * 0.012;
    if (abs(d) < 0.0015) { hit = 1.0; }
    travel += clamp(abs(d) * 0.58, 0.002, 0.12);
    if (travel > 7.5) { travel = 0.0; }
  }
  let fog = exp(-travel * 0.16);
  let base = vec3(0.02,0.055,0.11) + vec3(0.12,0.55,0.95) * glow;
  let pulse = 0.7 + 0.3 * sin(params.time * 0.8 + travel * 3.0);
  return vec4(base * fog + hit * vec3(0.18,0.72,1.0) * pulse, 1.0);
}`;

export const webglVertex = `#version 300 es
precision highp float;
const vec2 P[3]=vec2[3](vec2(-1.,-1.),vec2(3.,-1.),vec2(-1.,3.));
out vec2 uv;
void main(){
  gl_Position=vec4(P[gl_VertexID],0.,1.);
  uv=P[gl_VertexID]*.5+.5;
}`;

export const webglFragment = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 color;
uniform vec2 res;
uniform float time;
uniform int steps;
uniform int fractal;
float mapScene(vec3 p){
  vec3 z=p;
  float s=1.;
  for(int i=0; i<16; i++){
    if(i>=fractal)break;
    z=abs(z)/max(dot(z,z),.12)-vec3(.76,.72,.86);
    float c=cos(time*.09),q=sin(time*.09);
    z.xy=mat2(c,-q,q,c)*z.xy;
    s*=1.18;
  }
  return max(length(z)/s-.025,(length(p-vec3(0,0,2.8))-1.15)*.32);
}
void main(){
  float a=res.x/max(res.y,1.);
  vec2 p=(uv*2.-1.)*vec2(a,1);
  vec3 ro=vec3(0,0,-3.3),rd=normalize(vec3(p,1.55));
  float t=0.,g=0.,h=0.;
  for(int i=0; i<192; i++){
    if(i>=steps)break;
    float d=mapScene(ro+rd*t);
    g+=exp(-abs(d)*22.)*.012;
    if(abs(d)<.0015){
      h=1.;
    }
    t+=clamp(abs(d)*.58,.002,.12);
    if(t>7.5)t=0.;
  }
  float fog=exp(-t*.16),pulse=.7+.3*sin(time*.8+t*3.);
  color=vec4((vec3(.02,.055,.11)+vec3(.12,.55,.95)*g)*fog+h*vec3(.18,.72,1.)*pulse,1);
}`;
