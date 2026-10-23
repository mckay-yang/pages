// Dependency-free GPU lifecycle/fault-injection tests. No real GPU is used here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = ['shaders.js', 'gpu.js'].map(name =>
  fs.readFileSync(path.join(__dirname, '../docs/app', name), 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/^export /gm, '')
).join('\n');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function settle() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function harness(withGL = false) {
  const devices = [], rafs = new Map(), timers = new Map(), errors = [], glContexts = [];
  let nextId = 0, gpuAvailable = true, glCompilationFails = false;
  const gates = { adapter: null, device: null, validation: null };

  class Canvas extends EventTarget {
    constructor() {
      super();
      this.width = 1024;
      this.height = 768;
    }
    cloneNode() { return new Canvas(); }
    replaceWith() {}
    getContext(kind) {
      assert.equal(kind, 'webgl2');
      if (!withGL) return null;
      const gl = {
        canvas: this, createProgram: () => ({}), createShader: () => ({}),
        getParameter: () => [8192, 8192],
        TIMEOUT_EXPIRED: 1, WAIT_FAILED: 2, ALREADY_SIGNALED: 3,
        draws: 0, fences: new Set(), flush() {},
        fenceSync() {
          const fence = { status: gl.TIMEOUT_EXPIRED };
          gl.fences.add(fence);
          return fence;
        },
        clientWaitSync(fence, flags, timeout) {
          assert.equal(timeout, 0);
          return fence.status;
        },
        deleteSync(fence) { assert(gl.fences.delete(fence)); },
        released: false, shaderSource() {}, compileShader() {},
        getShaderParameter: () => !glCompilationFails,
        getShaderInfoLog: () => 'simulated compilation failure',
        attachShader() {}, linkProgram() {}, getProgramParameter: () => true,
        getUniformLocation: () => ({}),
        getExtension: () => ({ loseContext() { gl.released = true; } }),
        viewport() {}, useProgram() {}, uniform2f() {}, uniform1f() {},
        uniform1i() {}, drawArrays() { gl.draws++; }
      };
      glContexts.push(gl);
      return gl;
    }
  }

  function createDevice() {
    const device = new EventTarget();
    const lost = deferred();
    Object.assign(device, {
      limits: { maxTextureDimension2D: 8192 },
      lost: lost.promise,
      lose: info => lost.resolve(info),
      dead: false, submissions: 0, done: [], textures: [],
      destroy() { this.dead = true; lost.resolve({ reason: 'destroyed' }); },
      pushErrorScope() {},
      async popErrorScope() {
        if (gates.validation) await gates.validation.promise;
        return null;
      },
      createShaderModule: () => ({}),
      createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBuffer: () => ({ destroy() {} }), createBindGroup: () => ({}),
      createSampler: () => ({}),
      createTexture(descriptor) {
        assert.equal(descriptor.usage, 20);
        const texture = {
          width: descriptor.size[0], height: descriptor.size[1], destroyed: false,
          createView: () => ({}), destroy() { this.destroyed = true; }
        };
        this.textures.push(texture);
        return texture;
      },
      createCommandEncoder: () => ({
        beginComputePass: () => ({
          setPipeline() {}, setBindGroup() {},
          dispatchWorkgroups(count) { assert(count <= 1024); }, end() {}
        }),
        beginRenderPass: () => ({
          setPipeline() {}, setBindGroup() {},
          setScissorRect(x, y, width, height) { assert(width <= 512 && height <= 512); },
          draw() {}, end() {}
        }),
        finish: () => ({})
      }),
      queue: {
        writeBuffer() {},
        submit() { assert(!device.dead); device.submissions++; },
        onSubmittedWorkDone() {
          const completion = deferred();
          device.done.push(completion);
          return completion.promise;
        }
      }
    });
    devices.push(device);
    return device;
  }

  const context = vm.createContext({
    console, performance,
    setTimeout(fn, ms) { const id = ++nextId; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id),
    requestAnimationFrame(fn) { const id = ++nextId; rafs.set(id, fn); return id; },
    cancelAnimationFrame: id => rafs.delete(id),
    innerWidth: 1024, innerHeight: 768, devicePixelRatio: 2,
    navigator: { gpu: { async requestAdapter() {
      if (gates.adapter) await gates.adapter.promise;
      return gpuAvailable ? { async requestDevice() {
        const device = createDevice();
        if (gates.device) await gates.device.promise;
        return device;
      } } : null;
    } } },
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, STORAGE: 4 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4 }
  });
  const { GpuWorkload, nextGPUChunk } = vm.runInContext(
    source + '\n({ GpuWorkload, nextGPUChunk });', context
  );
  const workload = new GpuWorkload({ canvas: new Canvas(), onError: error => errors.push(error) });
  return {
    workload, nextGPUChunk, devices, rafs, timers, errors, context, glContexts,
    setGPUAvailable(value) { gpuAvailable = value; },
    failGLCompilation() { glCompilationFails = true; },
    gate(stage) { gates[stage] = deferred(); return gates[stage]; },
    async fireTimer(id) {
      const timer = timers.get(id);
      timers.delete(id);
      await timer.fn();
      await settle();
    }
  };
}

function assertStopped(harness) {
  assert.equal(harness.workload.phase, 'stopped');
  assert.equal(harness.rafs.size, 0);
  assert.equal(harness.timers.size, 0);
  assert(harness.devices.every(device => device.dead));
  assert(harness.devices.every(device => device.textures.every(texture => texture.destroyed)));
  assert(harness.glContexts.every(gl => gl.fences.size === 0 && gl.released));
}

async function checkCoverageAndRecovery() {
  const h = harness(true), workload = h.workload;
  const cursor = { elementCount: 4194304, computeOffset: 0, computePass: 0, renderTile: 0 };
  for (let cycle = 0; cycle < 2; cycle++) {
    let elements = 0, pixels = 0, chunks = 0, expectedOffset = 0;
    do {
      const chunk = h.nextGPUChunk(cursor, 2731, 2049);
      chunks++;
      if (chunk.kind === 'compute') {
        assert.equal(chunk.offset, expectedOffset);
        elements += chunk.count;
        expectedOffset = (expectedOffset + chunk.count) % cursor.elementCount;
      } else {
        assert(chunk.x + chunk.width <= 2731 && chunk.y + chunk.height <= 2049);
        pixels += chunk.width * chunk.height;
      }
    } while (cursor.computePass || cursor.computeOffset || cursor.renderTile);
    assert.equal(elements, cursor.elementCount * 4);
    assert.equal(pixels, 2731 * 2049);
    assert(chunks > 64 && chunks < 128);
  }

  await workload.start();
  await settle();
  assert.equal(workload.gpu.pending, 16);
  assert.equal(h.devices[0].submissions, 16);
  assert.equal(h.devices[0].done.length, 4, 'One fence per four of sixteen queued jobs');
  assert.equal(h.rafs.size, 0, 'Completion callbacks own WebGPU queue refills');
  const startedAt = workload.startedAt;

  h.devices[0].lose({ reason: 'unknown', message: 'simulated reset' });
  await settle();
  assert.equal(workload.phase, 'running');
  assert.equal(workload.startedAt, startedAt, 'Recovery stays in the same run');
  assert.equal(h.devices.length, 2);
  assert.equal(workload.gpu.pending, 16);
  const submissions = h.devices[1].submissions;
  h.devices[0].done.forEach(completion => completion.resolve());
  await settle();
  assert.equal(h.devices[1].submissions, submissions, 'Old completions cannot submit new work');

  h.devices[1].done.shift().resolve();
  await settle();
  assert.equal(workload.gpu.pending, 16);
  assert.equal(h.devices[1].submissions, submissions + 4);
  assert.equal(workload.diagnostics.gpuCompletionCallbacks, 1);
  assert.equal(workload.diagnostics.gpuComputedElements, 4 * 262144);
  h.devices[1].done.at(-1).resolve();
  await settle();
  const completed = workload.diagnostics.gpuCompletedChunks;
  h.devices[1].done[0].resolve();
  await settle();
  assert.equal(workload.gpu.pending, 16);
  assert.equal(workload.diagnostics.gpuCompletedChunks, completed, 'Older checkpoints are not counted twice');

  const oldTexture = workload.gpu.target;
  h.context.innerWidth = 1250;
  h.context.devicePixelRatio = 3;
  workload.resize();
  h.devices[1].done.at(-1).resolve();
  await settle();
  assert(oldTexture.destroyed);
  assert.equal(workload.gpu.target.width, 3750, 'Use native resolution above 2x');
  h.context.innerWidth = 4096;
  workload.resize();
  h.devices[1].done.at(-1).resolve();
  await settle();
  assert.equal(workload.gpu.target.width, 8192, 'Respect the actual texture limit');
  assert.equal(workload.gpu.target.height, 1536);

  h.devices[1].lose({ message: 'second reset' });
  await settle();
  assert.equal(h.devices.length, 2, 'Only one immediate rebuild per run');
  assert.equal(workload.backend, 'webgl2');
  const gl = workload.gl.gl;
  assert.equal(gl.draws, 2);
  await h.fireTimer(workload.glTimer);
  assert.equal(gl.draws, 2, 'Pending GL commands never accumulate');
  workload.gl.fences[0].status = gl.ALREADY_SIGNALED;
  await h.fireTimer(workload.glTimer);
  assert.equal(gl.draws, 3, 'A completed GL draw frees one slot without a display frame');
  assert.equal(gl.fences.size, 2);
  workload.canvas.dispatchEvent(new Event('webglcontextlost'));
  await settle();
  assert.equal(gl.fences.size, 0);
  assert.equal(workload.glTimer, 0);
  assert.equal(workload.backend, 'cpu-only');
  assert.equal(h.timers.get(workload.retryTimer).ms, 30000);

  await h.fireTimer(workload.retryTimer);
  assert.equal(workload.backend, 'webgpu');
  assert.equal(workload.retryAttempts, 1);
  assert.equal(workload.gpu.pending, 16);
  assert.equal(workload.retryTimer, 0);
  assert.equal(workload.startedAt, startedAt);
  h.setGPUAvailable(false);
  h.devices[2].lose({ message: 'recurring reset' });
  await settle();
  assert.equal(h.timers.get(workload.retryTimer).ms, 60000);
  await h.fireTimer(workload.retryTimer);
  assert.equal(h.timers.get(workload.retryTimer).ms, 120000);
  await h.fireTimer(workload.retryTimer);
  assert.equal(workload.retryAttempts, 3);
  assert.equal(workload.retryTimer, 0, 'Delayed retries have a finite budget');
  workload.stop();
  await settle();
  assertStopped(h);
}

async function checkStaleTimer() {
  const h = harness();
  h.setGPUAvailable(false);
  await h.workload.start();
  const oldTimer = h.timers.get(h.workload.retryTimer);
  h.workload.stop();
  await h.workload.start();
  const newTimerId = h.workload.retryTimer;
  await oldTimer.fn();
  await settle();
  assert.equal(h.workload.retryTimer, newTimerId, 'Stale timers cannot erase a new run timer');
  h.workload.stop();
  assertStopped(h);
}

async function checkLateInitialization() {
  for (const stage of ['adapter', 'device', 'validation']) {
    const h = harness();
    const gate = h.gate(stage);
    const starting = h.workload.start();
    await settle();
    assert.equal(h.workload.phase, 'initializing');
    h.workload.stop();
    gate.resolve();
    await starting;
    await settle();
    assertStopped(h);
  }

  const h = harness();
  await h.workload.start();
  const gate = h.gate('adapter');
  h.devices[0].lose({ message: 'reset before stop' });
  await settle();
  h.workload.stop();
  const restarting = h.workload.start();
  gate.resolve();
  await restarting;
  await settle();
  assert.equal(h.workload.phase, 'running');
  assert.equal(h.devices.length, 2, 'Stale recovery cannot allocate a device for a new run');
  assert.equal(h.workload.gpu.device, h.devices[1]);
  h.workload.stop();
  await settle();
  assertStopped(h);
}

async function checkFailedGLSetup() {
  const h = harness(true);
  h.setGPUAvailable(false);
  h.failGLCompilation();
  await h.workload.start();
  assert.equal(h.workload.backend, 'cpu-only');
  assert(h.errors.some(error => error.includes('simulated compilation failure')));
  assert(h.glContexts.every(gl => gl.released), 'Failed setup releases its WebGL context');
  h.workload.stop();
  assertStopped(h);
}

(async () => {
  await checkCoverageAndRecovery();
  await checkStaleTimer();
  await checkLateInitialization();
  await checkFailedGLSetup();
  console.log('PASS: GPU coverage, queue depth, checkpoint ordering, resizing, bounded recovery, stale timers, initialization races and disposal');
})().catch(error => { console.error(error); process.exitCode = 1; });
