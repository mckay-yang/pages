// The session owns the run, timer and stop boundary. Each workload owns its resources.
// idle -> running -> idle; leaving the page -> suspended -> idle on return.
export class BurnSession {
  constructor({ workers, neural, gpu, wake, onChange, onError }) {
    this.workers = workers;
    this.neural = neural;
    this.gpu = gpu;
    this.wake = wake;
    this.onChange = onChange;
    this.onError = onError;
    this.phase = 'idle';
    this.generation = 0;
    this.startedAt = 0;
    this.elapsed = 0;
    this.timer = 0;
    this.lastStop = null;
  }

  get running() {
    return this.phase === 'running';
  }

  get elapsedMs() {
    return this.running ? Math.max(0, performance.now() - this.startedAt) : this.elapsed;
  }

  async start() {
    if (this.phase !== 'idle') return;
    const generation = ++this.generation;
    this.phase = 'running';
    this.startedAt = performance.now();
    this.elapsed = 0;
    this.onChange();
    try {
      this.wake.start();
      this.workers.start();
      this.neural.start();
      this.timer = setInterval(() => {
        this.wake.refresh();
        this.onChange();
      }, 1000);
      await this.gpu.start();
    } catch (error) {
      if (generation !== this.generation) return;
      this.onError(error);
      this.stop('startup-error');
    }
  }

  stop(reason = 'button') {
    const elapsedMs = this.elapsedMs;
    if (this.running) {
      this.lastStop = { reason, elapsedMs, at: new Date().toISOString() };
      console.info('Battery drain stopped:', this.lastStop);
    }
    this.elapsed = elapsedMs;
    if (this.phase !== 'suspended') this.phase = 'idle';
    this.generation++;
    clearInterval(this.timer);
    this.timer = 0;
    this.wake.stop();
    this.workers.stop();
    this.neural.stop();
    this.gpu.stop();
    this.onChange();
  }

  suspend(reason = 'document-hidden') {
    this.stop(reason);
    this.phase = 'suspended';
  }

  resume() {
    if (this.phase === 'suspended') this.phase = 'idle';
  }
}
