const STORAGE_KEY = 'battery-drain-run';

// One small snapshot per tab survives a document reload, including one that
// cannot run pagehide. It records evidence only; starting a run remains explicit.
export class RunHistory {
  constructor() {
    this.storage = null;
    this.previous = null;
    this.error = null;
    try {
      this.storage = sessionStorage;
      const saved = this.storage.getItem(STORAGE_KEY);
      if (saved === null) return;
      const record = JSON.parse(saved);
      if (record.format !== 1 || typeof record.running !== 'boolean' ||
          !Number.isFinite(record.elapsedMs) || record.elapsedMs < 0 ||
          typeof record.updatedAt !== 'string') {
        throw new Error('Invalid saved run history');
      }
      this.previous = record;
    } catch (error) {
      this.failed(error);
    }
  }

  write(session) {
    if (!this.storage) return;
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify({
        format: 1,
        running: session.running,
        elapsedMs: session.elapsedMs,
        updatedAt: new Date().toISOString(),
        lastStop: session.lastStop,
      }));
    } catch (error) {
      this.failed(error);
    }
  }

  failed(error) {
    this.storage = null;
    this.error = error.message;
    console.warn('Run history:', error);
  }
}
