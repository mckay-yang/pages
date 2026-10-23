// A run owns at most one screen lock. A late request belongs to its original run.
export class ScreenWakeLock {
  constructor(onError) {
    this.onError = onError;
    this.enabled = false;
    this.generation = 0;
    this.lock = null;
    this.locks = new Set();
    this.releases = new Map();
    this.pending = false;
    this.retryTimer = 0;
    this.status = 'stopped';
  }

  start() {
    this.enabled = true;
    this.refresh();
  }

  stop() {
    this.enabled = false;
    this.generation++;
    clearTimeout(this.retryTimer);
    this.retryTimer = 0;
    this.lock = null;
    this.status = 'stopped';
    return Promise.all([...this.locks].map(lock => this.release(lock)));
  }

  canRequest() {
    return this.enabled && document.visibilityState === 'visible';
  }

  scheduleRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = 0;
    if (!this.canRequest()) return;
    this.status = 'waiting';
    this.retryTimer = setTimeout(() => {
      this.retryTimer = 0;
      this.refresh();
    }, 3000);
  }

  release(lock) {
    if (this.releases.has(lock)) return this.releases.get(lock);
    this.locks.add(lock);
    const pending = this.releaseHeldLock(lock).finally(() => this.releases.delete(lock));
    this.releases.set(lock, pending);
    return pending;
  }

  async releaseHeldLock(lock) {
    // Retain the existing bounded retry for a browser release failure.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (!lock.released) await lock.release();
        this.locks.delete(lock);
        return;
      } catch (error) {
        if (attempt === 2) {
          // Keep ownership so a later Stop/pagehide can retry the failed release.
          if (!this.enabled) this.status = 'release-failed';
          this.onError(new Error('唤醒锁释放失败，请关闭此标签页：' + error.message));
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }
  }

  async refresh() {
    if (this.lock?.released) this.lock = null;
    if (!this.canRequest() || this.pending || this.lock) return;
    if (!navigator.wakeLock) {
      this.status = 'unavailable';
      return;
    }
    clearTimeout(this.retryTimer);
    this.retryTimer = 0;
    this.pending = true;
    this.status = 'requesting';
    const generation = this.generation;
    try {
      const lock = await navigator.wakeLock.request('screen');
      this.locks.add(lock);
      lock.addEventListener('release', () => {
        this.locks.delete(lock);
        if (this.lock !== lock) return;
        this.lock = null;
        this.scheduleRetry();
      }, { once: true });
      if (generation !== this.generation || !this.canRequest()) {
        await this.release(lock);
        return;
      }
      this.lock = lock;
      this.status = 'held';
      if (lock.released) {
        this.locks.delete(lock);
        this.lock = null;
        this.scheduleRetry();
      }
    } catch (error) {
      if (generation !== this.generation || !this.canRequest()) return;
      console.warn('Screen Wake Lock:', error);
      this.scheduleRetry();
    } finally {
      this.pending = false;
      if (generation !== this.generation && this.canRequest()) this.refresh();
    }
  }
}
