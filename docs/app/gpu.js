import { computeWGSL, renderWGSL, webglVertex, webglFragment } from './shaders.js?v=0.1.10';

// Work per cycle is independent of queue size: four full compute sweeps, then
// one full-resolution raymarch. Batching bounds individual GPU submissions.
const LOAD = Object.freeze({ iterations: 512, dispatches: 4, steps: 192, fractal: 16 });
const QUEUE = Object.freeze({ computeElements: 262144, tileSize: 512, depth: 16, checkpoint: 4 });
const RETRY_DELAYS = [30000, 60000, 120000];

export function nextGPUChunk(cursor, width, height) {
  if (cursor.computePass < LOAD.dispatches) {
    const offset = cursor.computeOffset;
    const count = Math.min(QUEUE.computeElements, cursor.elementCount - offset);
    cursor.computeOffset += count;
    if (cursor.computeOffset >= cursor.elementCount) {
      cursor.computeOffset = 0;
      cursor.computePass++;
    }
    return { kind: 'compute', offset, count };
  }

  const columns = Math.ceil(width / QUEUE.tileSize);
  const rows = Math.ceil(height / QUEUE.tileSize);
  const tile = cursor.renderTile++;
  const x = (tile % columns) * QUEUE.tileSize;
  const y = Math.floor(tile / columns) * QUEUE.tileSize;
  if (cursor.renderTile >= columns * rows) {
    cursor.renderTile = 0;
    cursor.computePass = 0;
  }
  return {
    kind: 'render', x, y,
    width: Math.min(QUEUE.tileSize, width - x),
    height: Math.min(QUEUE.tileSize, height - y)
  };
}

function emptyMetrics() {
  return {
    gpuErrors: [], gpuRecoveries: 0, gpuCompletedChunks: 0,
    gpuCompletionCallbacks: 0, gpuComputedElements: 0, gpuRenderedPixels: 0
  };
}

export class GpuWorkload {
  constructor({ canvas, onError = console.error }) {
    this.canvas = canvas;
    this.onError = onError;
    this.phase = 'stopped';
    this.backend = 'none';
    this.generation = 0;
    this.gpu = null;
    this.gl = null;
    this.glTimer = 0;
    this.retryTimer = 0;
    this.retryAttempts = 0;
    this.resizeNeeded = true;
    this.metrics = emptyMetrics();
  }

  get diagnostics() {
    return {
      ...this.metrics,
      gpu: this.phase === 'running' ? this.backend : this.phase,
      gpuRetryAttempts: this.retryAttempts,
      gpuRetryScheduled: Boolean(this.retryTimer)
    };
  }

  isCurrent(generation) {
    return this.phase !== 'stopped' && generation === this.generation;
  }

  async start() {
    if (this.phase !== 'stopped') return;
    this.generation++;
    this.metrics = emptyMetrics();
    this.retryAttempts = 0;
    this.startedAt = performance.now();
    this.phase = 'initializing';
    await this.rebuild();
  }

  stop() {
    this.phase = 'stopped';
    this.generation++;
    clearTimeout(this.retryTimer);
    this.retryTimer = 0;
    this.dispose();
  }

  resize() {
    this.resizeNeeded = true;
  }

  // Both device-loss recovery and delayed upgrades enter this single path.
  // Each await is guarded by generation so Stop invalidates pending work.
  async rebuild({ allowWebGPU = true, allowWebGL = true } = {}) {
    const generation = this.generation;
    this.dispose();
    try {
      if (allowWebGPU) {
        try {
          if (await this.initWebGPU(generation)) return;
        } catch (error) {
          if (!this.isCurrent(generation)) return;
          this.onError(`WebGPU unavailable; using WebGL2 fallback.\n${error.message}`);
          this.dispose();
        }
      }
      if (!this.isCurrent(generation)) return;
      if (allowWebGL) this.initWebGL();
      else this.backend = 'cpu-only';
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.dispose();
      this.backend = 'cpu-only';
      this.onError(`GPU initialization failed. Other workloads continue.\n${error.message}`);
    } finally {
      if (this.isCurrent(generation)) {
        this.phase = 'running';
        if (this.backend !== 'cpu-only') this.frame(performance.now());
        this.scheduleUpgrade();
      }
    }
  }

  async handleFailure(info) {
    if (this.phase !== 'running') return;
    const backend = this.backend;
    this.phase = 'recovering';
    this.metrics.gpuErrors.push({
      backend,
      elapsedMs: performance.now() - this.startedAt,
      message: info.message || info.reason || 'unknown'
    });
    this.metrics.gpuErrors = this.metrics.gpuErrors.slice(-8);
    console.warn('GPU workload interrupted:', info);

    // One immediate WebGPU retry per run. WebGL loss falls back to CPU-only.
    const allowWebGPU = backend === 'webgpu' && this.metrics.gpuRecoveries++ === 0;
    await this.rebuild({ allowWebGPU, allowWebGL: backend === 'webgpu' });
  }

  scheduleUpgrade() {
    if (this.phase !== 'running' || this.backend === 'webgpu' || this.retryTimer ||
        this.retryAttempts >= RETRY_DELAYS.length) return;
    const generation = this.generation;
    const timer = setTimeout(async () => {
      if (this.retryTimer !== timer || !this.isCurrent(generation)) return;
      this.retryTimer = 0;
      if (this.phase !== 'running') return; // Rebuild will schedule the next attempt.
      this.retryAttempts++;
      this.phase = 'recovering';
      await this.rebuild();
    }, RETRY_DELAYS[this.retryAttempts]);
    this.retryTimer = timer;
  }

  async initWebGPU(generation) {
    if (!navigator.gpu) return false;
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter || !this.isCurrent(generation)) return false;
    const device = await adapter.requestDevice();
    if (!this.isCurrent(generation)) {
      device.destroy();
      return false;
    }

    try {
      let lostInfo = null;
      device.lost.then(info => {
        lostInfo = info;
        if (this.gpu?.device === device) this.handleFailure(info);
      });
      device.addEventListener('uncapturederror', event => {
        if (this.gpu?.device === device) this.handleFailure({ message: event.error.message });
      });
      const format = 'rgba8unorm';
      device.pushErrorScope('validation');
      const computeModule = device.createShaderModule({ code: computeWGSL });
      const renderModule = device.createShaderModule({ code: renderWGSL });
      const computePipeline = device.createComputePipeline({
        layout: 'auto', compute: { module: computeModule, entryPoint: 'main' }
      });
      const renderPipeline = device.createRenderPipeline({
        layout: 'auto', vertex: { module: renderModule, entryPoint: 'vs' },
        fragment: { module: renderModule, entryPoint: 'fs', targets: [{ format }] },
        primitive: { topology: 'triangle-list' }
      });
      const uniformUsage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
      const computeUniform = device.createBuffer({ size: 16, usage: uniformUsage });
      const renderUniform = device.createBuffer({ size: 32, usage: uniformUsage });
      const renderBindGroup = device.createBindGroup({
        layout: renderPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: renderUniform } }]
      });
      const validationError = await device.popErrorScope();
      if (!this.isCurrent(generation)) {
        device.destroy();
        return false;
      }
      if (validationError) throw new Error(validationError.message);
      if (lostInfo) throw new Error(lostInfo.message || 'GPU lost during initialization');

      this.gpu = {
        device, format,
        sampler: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }),
        target: null, storage: null, computeBindGroup: null,
        computePipeline, renderPipeline, computeUniform, renderUniform, renderBindGroup,
        elementCount: 0, pending: 0, submitted: 0, completed: 0,
        computedElements: 0, renderedPixels: 0, completedElements: 0, completedPixels: 0,
        computeOffset: 0, computePass: 0, renderTile: 0
      };
      this.resizeCanvas();
      this.createStorage();
      this.backend = 'webgpu';
      clearTimeout(this.retryTimer);
      this.retryTimer = 0;
      return true;
    } catch (error) {
      if (this.gpu?.device === device) this.dispose();
      else device.destroy();
      throw error;
    }
  }

  createStorage() {
    const gpu = this.gpu;
    const bytes = 16 * 1024 * 1024;
    gpu.storage = gpu.device.createBuffer({
      size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    const seed = new Float32Array(bytes / 4);
    for (let i = 0; i < seed.length; i++) seed[i] = (i % 1024) / 1024 + 0.001;
    gpu.device.queue.writeBuffer(gpu.storage, 0, seed);
    gpu.elementCount = seed.length;
    this.bindComputeResources();
  }

  bindComputeResources() {
    const gpu = this.gpu;
    if (!gpu.storage || !gpu.target) return;
    gpu.computeBindGroup = gpu.device.createBindGroup({
      layout: gpu.computePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: gpu.storage } },
        { binding: 1, resource: { buffer: gpu.computeUniform } },
        { binding: 2, resource: gpu.target.createView() },
        { binding: 3, resource: gpu.sampler }
      ]
    });
  }

  initWebGL() {
    const gl = this.canvas.getContext('webgl2', {
      antialias: false, powerPreference: 'high-performance'
    });
    if (!gl) {
      this.backend = 'cpu-only';
      return;
    }
    // Own the context before compilation so failed setup also releases it.
    this.gl = { gl, program: null, uniforms: null };
    const compile = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(shader));
      }
      return shader;
    };
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, webglVertex));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, webglFragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program));
    }
    const uniforms = Object.fromEntries(
      ['res', 'time', 'steps', 'fractal'].map(name => [name, gl.getUniformLocation(program, name)])
    );
    this.gl = { gl, program, uniforms, fences: [], limits: gl.getParameter(gl.MAX_VIEWPORT_DIMS) };
    gl.canvas.addEventListener('webglcontextlost', () => {
      if (this.gl?.gl === gl) this.handleFailure({ message: 'WebGL context lost' });
    });
    this.backend = 'webgl2';
  }

  resizeCanvas() {
    const maxSize = this.gpu?.device.limits.maxTextureDimension2D;
    const [maxWidth, maxHeight] = this.gl?.limits ?? [maxSize, maxSize];
    const dpr = Math.min(devicePixelRatio || 1, maxWidth / innerWidth, maxHeight / innerHeight);
    const width = Math.max(1, Math.floor(innerWidth * dpr));
    const height = Math.max(1, Math.floor(innerHeight * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.resizeNeeded = false;
    const gpu = this.gpu;
    if (gpu && (gpu.targetWidth !== width || gpu.targetHeight !== height)) {
      const target = gpu.device.createTexture({
        size: [width, height], format: gpu.format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      gpu.target?.destroy();
      gpu.target = target;
      gpu.targetWidth = width;
      gpu.targetHeight = height;
      gpu.renderTile = 0;
      this.bindComputeResources();
    }
  }

  submitChunk(now) {
    const gpu = this.gpu;
    const { device } = gpu;
    const encoder = device.createCommandEncoder();
    const chunk = nextGPUChunk(gpu, this.canvas.width, this.canvas.height);
    if (chunk.kind === 'compute') {
      const params = new ArrayBuffer(16);
      const view = new DataView(params);
      view.setUint32(0, LOAD.iterations, true);
      view.setUint32(4, gpu.elementCount, true);
      view.setFloat32(8, now * 0.000001, true);
      view.setUint32(12, chunk.offset, true);
      device.queue.writeBuffer(gpu.computeUniform, 0, params);
      const pass = encoder.beginComputePass();
      pass.setPipeline(gpu.computePipeline);
      pass.setBindGroup(0, gpu.computeBindGroup);
      pass.dispatchWorkgroups(Math.ceil(chunk.count / 256));
      pass.end();
      gpu.computedElements += chunk.count;
    } else {
      const params = new ArrayBuffer(32);
      const view = new DataView(params);
      view.setFloat32(0, this.canvas.width, true);
      view.setFloat32(4, this.canvas.height, true);
      view.setFloat32(8, now / 1000, true);
      view.setUint32(12, LOAD.steps, true);
      view.setUint32(16, LOAD.fractal, true);
      device.queue.writeBuffer(gpu.renderUniform, 0, params);
      const pass = encoder.beginRenderPass({ colorAttachments: [{
        view: gpu.target.createView(), clearValue: { r: .01, g: .015, b: .025, a: 1 },
        loadOp: chunk.x === 0 && chunk.y === 0 ? 'clear' : 'load', storeOp: 'store'
      }] });
      pass.setScissorRect(chunk.x, chunk.y, chunk.width, chunk.height);
      pass.setPipeline(gpu.renderPipeline);
      pass.setBindGroup(0, gpu.renderBindGroup);
      pass.draw(3);
      pass.end();
      gpu.renderedPixels += chunk.width * chunk.height;
    }
    device.queue.submit([encoder.finish()]);
    gpu.pending = ++gpu.submitted - gpu.completed;
    if (gpu.submitted % QUEUE.checkpoint === 0) this.checkpoint(gpu);
  }

  checkpoint(gpu) {
    const generation = this.generation;
    const serial = gpu.submitted;
    const elements = gpu.computedElements;
    const pixels = gpu.renderedPixels;
    // Keep up to twelve jobs behind this fence; refill before the queue drains.
    gpu.device.queue.onSubmittedWorkDone().then(() => {
      if (!this.isCurrent(generation) || this.gpu !== gpu || serial <= gpu.completed) return;
      this.metrics.gpuCompletedChunks += serial - gpu.completed;
      this.metrics.gpuComputedElements += elements - gpu.completedElements;
      this.metrics.gpuRenderedPixels += pixels - gpu.completedPixels;
      this.metrics.gpuCompletionCallbacks++;
      gpu.completed = serial;
      gpu.completedElements = elements;
      gpu.completedPixels = pixels;
      gpu.pending = gpu.submitted - gpu.completed;
      this.frame(performance.now());
    }, error => {
      if (this.gpu === gpu) this.handleFailure({ message: error.message });
    });
  }

  frame(now) {
    if (this.phase !== 'running') return;
    try {
      if (this.resizeNeeded) this.resizeCanvas();
      if (this.backend === 'webgpu') {
        while (this.gpu.pending < QUEUE.depth) this.submitChunk(now);
      } else if (this.backend === 'webgl2') {
        this.fillWebGL(now);
      }
    } catch (error) {
      this.handleFailure({ message: error.message });
    }
  }

  fillWebGL(now) {
    // Poll without blocking input. Keep drawing even above the display refresh rate.
    const { gl, program, uniforms, fences } = this.gl;
    while (fences.length) {
      const status = gl.clientWaitSync(fences[0], 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) break;
      if (status === gl.WAIT_FAILED) throw new Error('WebGL fence failed');
      gl.deleteSync(fences.shift());
      this.metrics.gpuCompletedChunks++;
    }
    while (fences.length < 2) {
      gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
      gl.useProgram(program);
      gl.uniform2f(uniforms.res, gl.canvas.width, gl.canvas.height);
      gl.uniform1f(uniforms.time, now / 1000);
      gl.uniform1i(uniforms.steps, LOAD.steps);
      gl.uniform1i(uniforms.fractal, LOAD.fractal);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!fence) throw new Error('WebGL fence unavailable');
      fences.push(fence);
      gl.flush();
    }
    this.glTimer = setTimeout(() => this.frame(performance.now()), 0);
  }

  dispose() {
    clearTimeout(this.glTimer);
    this.glTimer = 0;
    const gpu = this.gpu;
    const fallback = this.gl;
    this.gpu = null;
    this.gl = null;
    this.backend = 'none';
    gpu?.target?.destroy();
    gpu?.device.destroy();
    for (const fence of fallback?.fences ?? []) fallback.gl.deleteSync(fence);
    fallback?.gl.getExtension('WEBGL_lose_context')?.loseContext();
    // A WebGL context permanently belongs to its canvas, including failed setup.
    const replacement = this.canvas.cloneNode(false);
    this.canvas.replaceWith(replacement);
    this.canvas = replacement;
    this.resizeNeeded = true;
  }
}
