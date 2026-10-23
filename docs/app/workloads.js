/** Owns every background Worker created for one battery-drain run. */
export class WorkloadPool {
  constructor() {
    this.workers = [];
    this.session = 0;
    this.statuses = {};
  }

  get diagnostics() {
    return this.statuses;
  }

  start() {
    this.stop();
    this.statuses = {};
    const cores = navigator.hardwareConcurrency || 4;
    // Start the asynchronous pipelines before filling every CPU with tight loops.
    const roles = ['media', 'crypto', ...Array(Math.ceil(cores / 4)).fill('memory')];
    const cpu = ['simd-integer', 'simd-float', 'float', 'matrix', 'simd-integer', 'simd-float'];
    for (let i = 0; i < Math.max(4, cores * 3); i++) roles.push(cpu[i % cpu.length]);
    for (const role of roles) {
      if (!this.spawn(role)) break;
    }
  }

  spawn(role) {
    const index = this.workers.length;
    const name = `${role}-${index}`;
    let worker;
    try {
      worker = new Worker(new URL('./workload-worker.js?v=0.1.10', import.meta.url), { type: 'module' });
    } catch (error) {
      // Reaching the browser's Worker limit must not stop the rest of the run.
      this.statuses[name] = { state: 'failed', detail: error.message };
      console.warn(name, error);
      return false;
    }
    const session = this.session;
    this.workers.push(worker);
    this.statuses[name] = { state: 'initializing', detail: role };
    worker.onmessage = ({ data }) => {
      if (session !== this.session) return;
      this.statuses[name] = data;
      if (data.state === 'failed') console.warn(name, data.detail);
    };
    worker.onerror = event => {
      if (session !== this.session) return;
      this.statuses[name] = { state: 'failed', detail: event.message };
      console.warn(name, event.message);
    };
    worker.postMessage({ role, seed: index + 1 });
    return true;
  }

  stop() {
    this.session++;
    for (const worker of this.workers) worker.terminate();
    this.workers = [];
    for (const status of Object.values(this.statuses)) {
      if (status.state === 'initializing' || status.state === 'running') status.state = 'stopped';
    }
  }
}
