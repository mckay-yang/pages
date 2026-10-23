// No browser or packages needed: exercise ownership at each asynchronous API boundary.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const settle = async () => {
  for (let index = 0; index < 20; index++) await Promise.resolve();
};

function neuralEnvironment(blockedStage) {
  const gate = deferred();
  const resources = [];
  const calls = [];
  const resource = kind => {
    const item = { kind, destroyed: 0, destroy() { this.destroyed++; } };
    resources.push(item);
    return item;
  };
  const pause = async (stage, value) => {
    calls.push(stage);
    if (stage === blockedStage) await gate.promise;
    return value;
  };
  const context = Object.assign(resource('context'), {
    createTensor: () => pause('tensor', resource('tensor')),
    writeTensor() {},
    outputs: [],
    dispatch(graph, inputs, { output }) { this.outputs.push(output); },
    readTensor: () => pause('read', new ArrayBuffer(0))
  });
  globalThis.MLGraphBuilder = class {
    input() { return {}; }
    matmul() { return {}; }
    relu() { return {}; }
    build() { return pause('graph', resource('graph')); }
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { ml: { createContext: () => pause('context', context) } }
  });
  return { gate, resources, calls, context };
}

async function testNeuralLifecycle(NeuralWorkload) {
  for (const stage of ['context', 'graph', 'tensor', 'read']) {
    const environment = neuralEnvironment(stage);
    const neural = new NeuralWorkload();
    const running = neural.start();
    await settle();
    assert.equal(environment.calls.at(-1), stage);
    assert.equal(neural.status, stage === 'read' ? 'running' : 'initializing');
    if (stage === 'read') {
      assert.equal(environment.context.outputs.length, 2);
      assert.equal(new Set(environment.context.outputs).size, 2, 'Each pending read owns its output');
    }
    neural.stop();
    assert.equal(neural.status, 'stopped');
    environment.gate.resolve();
    await running;
    assert.equal(neural.resource, null);
    for (const resource of environment.resources) {
      assert.equal(resource.destroyed, 1, `${resource.kind} released once after stopping during ${stage}`);
    }
  }

  // A late context from the first run must not overwrite or destroy the second run.
  const old = neuralEnvironment('context');
  const neural = new NeuralWorkload();
  const oldRun = neural.start();
  await settle();
  neural.stop();
  const current = neuralEnvironment('read');
  const currentRun = neural.start();
  await settle();
  assert.equal(neural.status, 'running');
  const currentResource = neural.resource;
  old.gate.resolve();
  await oldRun;
  assert.equal(neural.resource, currentResource);
  assert.equal(neural.status, 'running');
  assert(current.resources.every(item => item.destroyed === 0));
  assert(old.resources.every(item => item.destroyed === 1));
  neural.stop();
  current.gate.resolve();
  await currentRun;
  assert(current.resources.every(item => item.destroyed === 1));

  const failing = neuralEnvironment('none');
  failing.context.createTensor = async () => { throw new Error('tensor allocation rejected'); };
  await neural.start();
  assert.equal(neural.status, 'failed');
  assert(failing.resources.every(item => item.destroyed === 1));
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  await neural.start();
  assert.equal(neural.status, 'unavailable');
}

function testWorkerOwnership(WorkloadPool) {
  const created = [];
  let limit = Infinity;
  globalThis.Worker = class {
    constructor(url, options) {
      if (created.length === limit) throw new Error('Worker limit for test');
      assert(url.pathname.endsWith('/docs/app/workload-worker.js'));
      assert.equal(options.type, 'module');
      this.terminated = false;
      created.push(this);
    }
    postMessage(message) { this.message = message; }
    terminate() { this.terminated = true; }
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { hardwareConcurrency: 8 }
  });
  const pool = new WorkloadPool();
  pool.start();
  assert.equal(created.length, 28);
  const counts = {};
  created.forEach(({ message: { role, seed } }, index) => {
    counts[role] = (counts[role] || 0) + 1;
    assert.equal(seed, index + 1);
  });
  assert.deepEqual(counts, { 'simd-integer': 8, 'simd-float': 8, float: 4, matrix: 4, memory: 2, crypto: 1, media: 1 });
  const oldMessage = created[0].onmessage;
  oldMessage({ data: { state: 'running', detail: { rounds: 1 } } });
  pool.stop();
  assert(created.every(worker => worker.terminated));
  assert(Object.values(pool.diagnostics).every(status => status.state === 'stopped'));
  pool.start();
  oldMessage({ data: { state: 'failed', detail: 'late message' } });
  assert.equal(pool.diagnostics['media-0'].state, 'initializing');
  pool.stop();
  navigator.hardwareConcurrency = 32;
  pool.start();
  assert.equal(pool.workers.length, 106, 'No fixed 64-Worker ceiling');
  pool.stop();
  limit = created.length + 7;
  pool.start();
  assert.equal(pool.workers.length, 7);
  assert.equal(Object.values(pool.diagnostics).at(-1).state, 'failed');
  assert(pool.workers.every(worker => !worker.terminated));
  pool.stop();
}

async function compareCPUArithmetic() {
  // First-round results captured from v0.1.7 with seed 7 before extracting the Worker.
  const expected = {
    integer: -243724993,
    float: 0.00036657642470554837,
    matrix: 0.01465472113341093,
    memory: -883527724
  };
  const current = fs.readFileSync(path.join(root, 'docs/app/workload-worker.js'), 'utf8')
    .replace(/^import .*;\n/, '');
  async function firstResult(source, role, simdBinary = '') {
    let result;
    let elapsed = 0;
    const context = vm.createContext({
      console,
      self: {}, atob, simdBinary,
      performance: { now() { elapsed += 2000; return elapsed; } },
      postMessage(message) {
        if (message.state === 'running' && message.detail?.rounds) {
          result = message.detail;
          throw new Error('test: completed one arithmetic round');
        }
      }
    });
    vm.runInContext(source, context);
    await (context.onmessage || context.self.onmessage)({ data: { role, seed: 7 } });
    return JSON.parse(JSON.stringify(result));
  }
  for (const [role, checksum] of Object.entries(expected)) {
    const result = await firstResult(current, role);
    assert.equal(result.rounds, 1);
    assert.equal(result.role, role);
    assert(Math.abs(result.checksum - checksum) < 1e-12, `${role} arithmetic preserved`);
  }
  const { simdBinary } = await import('../docs/app/simd.js');
  for (const role of ['matrix', 'simd-integer', 'simd-float']) {
    const result = await firstResult(current, role, simdBinary);
    assert.equal(result.backend, 'wasm-simd128');
    assert(Number.isFinite(result.checksum));
    if (role === 'matrix') assert(Math.abs(result.checksum - expected.matrix) < 1e-7);
  }
}

async function testCryptoPipeline() {
  const jobs = [], ivs = new Set(), messages = [];
  const crypto = { subtle: {
    async generateKey() { return {}; },
    encrypt({ iv }) {
      ivs.add(Buffer.from(iv).toString('hex'));
      const job = deferred();
      jobs.push(job);
      return job.promise;
    },
    async digest() {}
  } };
  const context = vm.createContext({ crypto, self: { crypto }, performance, postMessage: msg => messages.push(msg) });
  const source = fs.readFileSync(path.join(root, 'docs/app/workload-worker.js'), 'utf8').replace(/^import .*;\n/, '');
  vm.runInContext(source, context);
  const running = context.self.onmessage({ data: { role: 'crypto' } });
  await settle();
  assert.equal(jobs.length, 4);
  jobs[2].resolve();
  await settle();
  assert.equal(jobs.length, 5, 'One fast lane refills without waiting for the others');
  assert.equal(ivs.size, 5);
  jobs[0].reject(new Error('crypto failure'));
  await running;
  jobs.forEach(job => job.resolve());
  await settle();
  assert.equal(jobs.length, 5);
  assert.equal(messages.at(-1).state, 'failed');
}

async function testMediaBackpressure() {
  const messages = [];
  const scheduled = [];
  const frames = [];
  const flushes = [];
  let encoder;
  let decoder;
  let channel;
  class VideoEncoder {
    static async isConfigSupported(config) { return { supported: true, config }; }
    constructor(callbacks) {
      this.callbacks = callbacks;
      this.state = 'unconfigured';
      this.pending = [];
      encoder = this;
    }
    get encodeQueueSize() { return this.pending.length; }
    configure() { this.state = 'configured'; }
    encode(frame) { this.pending.push(frame); }
    close() { this.state = 'closed'; }
    outputAll() {
      while (this.pending.length) {
        this.pending.shift();
        this.callbacks.output({}, { decoderConfig: {} });
      }
    }
  }
  class VideoDecoder {
    constructor(callbacks) {
      this.callbacks = callbacks;
      this.state = 'unconfigured';
      this.decoded = 0;
      decoder = this;
    }
    configure() { this.state = 'configured'; }
    decode() { this.decoded++; }
    flush() { const gate = deferred(); flushes.push(gate); return gate.promise; }
    close() { this.state = 'closed'; }
  }
  class VideoFrame {
    constructor() { this.closed = false; frames.push(this); }
    close() { this.closed = true; }
  }
  class OffscreenCanvas {
    getContext() {
      return {
        createImageData: () => ({ data: new Uint8ClampedArray(128 * 128 * 4) }),
        putImageData() {}, createPattern() { return {}; }, setTransform() {}, fillRect() {}
      };
    }
  }
  class MessageChannel {
    constructor() {
      this.port1 = { close() { this.closed = true; } };
      this.port2 = {
        postMessage: () => scheduled.push(() => this.port1.onmessage()),
        close() { this.closed = true; }
      };
      channel = this;
    }
  }
  const globals = { VideoEncoder, VideoDecoder, VideoFrame, OffscreenCanvas, MessageChannel };
  const context = vm.createContext({
    ...globals, self: globals, performance: { now: () => 2000 },
    postMessage: message => messages.push(message)
  });
  const source = fs.readFileSync(path.join(root, 'docs/app/workload-worker.js'), 'utf8')
    .replace(/^import .*;\n/, '');
  vm.runInContext(source, context);
  await context.self.onmessage({ data: { role: 'media', seed: 1 } });
  scheduled.shift()();
  assert.equal(encoder.pending.length, 8);
  encoder.pending.shift();
  encoder.callbacks.output({}, { decoderConfig: {} });
  decoder.callbacks.output(new VideoFrame());
  scheduled.shift()();
  assert.equal(encoder.pending.length, 8, 'Refill a single decoded frame without a batch flush');
  assert.equal(flushes.length, 0);
  encoder.outputAll();
  assert.equal(decoder.decoded, 9);
  assert.equal(flushes.length, 1);
  assert.equal(scheduled.length, 0, 'No growth if the decoder holds the entire pipeline');
  for (let i = 0; i < 8; i++) decoder.callbacks.output(new VideoFrame());
  flushes.shift().resolve();
  await settle();
  scheduled.shift()();
  assert.equal(encoder.pending.length, 8, 'A completed decode flush refills the encoder');
  assert(frames.every(frame => frame.closed));
  encoder.outputAll();
  decoder.callbacks.error(new Error('decoder reset'));
  flushes.shift().resolve();
  await settle();
  while (scheduled.length) scheduled.shift()();
  assert.equal(encoder.pending.length, 0);
  assert.equal(encoder.state, 'closed');
  assert.equal(decoder.state, 'closed');
  assert(channel.port1.closed && channel.port2.closed);
  assert.equal(messages.at(-1).state, 'failed', 'A late flush cannot revive failed codecs');
}

(async () => {
  const { WorkloadPool } = await import(pathToFileURL(path.join(root, 'docs/app/workloads.js')));
  const { NeuralWorkload } = await import(pathToFileURL(path.join(root, 'docs/app/neural.js')));
  await testNeuralLifecycle(NeuralWorkload);
  testWorkerOwnership(WorkloadPool);
  await compareCPUArithmetic();
  await testCryptoPipeline();
  await testMediaBackpressure();
  console.log('PASS: WebNN cleanup, Worker ownership and scaling, CPU arithmetic, crypto lanes, media pipeline and terminal failures');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
