// Node's built-in mocks exercise ownership and cancellation, not chip performance.
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

(async () => {
  const { ScreenWakeLock } = await import('../docs/app/wake-lock.js');
  const { BurnSession } = await import('../docs/app/session.js');
  const { ForegroundMotion } = await import('../docs/app/foreground.js');
  const { RunHistory } = await import('../docs/app/run-history.js');
  const document = new EventTarget();
  document.visibilityState = 'visible';
  global.document = document;
  const pending = [];
  Object.defineProperty(global, 'navigator', { configurable: true, value: {
    wakeLock: { request() { const request = deferred(); pending.push(request); return request.promise; } },
  }});
  const makeLock = () => {
    const lock = new EventTarget();
    lock.released = false;
    lock.release = async () => { lock.released = true; lock.dispatchEvent(new Event('release')); };
    return lock;
  };
  const errors = [];
  const wake = new ScreenWakeLock(error => errors.push(error));
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    wake.start();
    wake.refresh();
    assert.equal(pending.length, 1, 'Only one wake request in flight');
    wake.stop();
    wake.start();
    const staleLock = makeLock();
    pending.shift().resolve(staleLock);
    await settle();
    assert(staleLock.released, 'A lock returned after Stop is immediately released');
    assert.equal(pending.length, 1, 'The new run requests its own lock');
    const current = makeLock();
    pending.shift().resolve(current);
    await settle();
    assert.equal(wake.status, 'held');
    await current.release();
    assert.equal(wake.status, 'waiting');
    mock.timers.tick(3000);
    assert.equal(pending.length, 1, 'System release retries while running');
    wake.stop();
    const afterStop = makeLock();
    pending.shift().resolve(afterStop);
    await settle();
    assert(afterStop.released);
    mock.timers.tick(10000);
    assert.equal(pending.length, 0, 'Stop cancels acquisition retries');
    assert.equal(wake.status, 'stopped');

    wake.start();
    pending.shift().reject(new Error('Denied for test'));
    await settle();
    assert.equal(wake.status, 'waiting');
    wake.stop();
    mock.timers.tick(3000);
    assert.equal(pending.length, 0, 'Stop also cancels a rejected-request retry');
    document.visibilityState = 'hidden';
    wake.start();
    assert.equal(pending.length, 0, 'A hidden page cannot request a lock');
    wake.stop();
    document.visibilityState = 'visible';

    const failingRelease = makeLock();
    let releaseAttempts = 0;
    failingRelease.release = async () => { releaseAttempts++; throw Error('Release failed for test'); };
    const releasing = wake.release(failingRelease);
    await settle();
    mock.timers.tick(200); await settle();
    mock.timers.tick(200); await releasing;
    assert.equal(releaseAttempts, 3);
    assert.equal(errors.length, 1, 'An exhausted release failure stays observable');
    assert(wake.locks.has(failingRelease), 'A failed release retains ownership for later cleanup');
    failingRelease.release = async () => { releaseAttempts++; failingRelease.released = true; };
    await wake.stop();
    assert.equal(releaseAttempts, 4, 'A later Stop retries the retained lock');
    assert.equal(wake.locks.size, 0);

    const trace = [];
    const gpuRequests = [];
    const service = name => ({
      start() { trace.push(name + ':start'); },
      stop() { trace.push(name + ':stop'); },
      refresh() { trace.push(name + ':refresh'); },
    });
    const gpu = service('gpu');
    gpu.start = () => { const request = deferred(); gpuRequests.push(request); return request.promise; };
    const sessionErrors = [];
    const session = new BurnSession({
      workers: service('workers'), neural: service('neural'), gpu, wake: service('wake'),
      onChange() {}, onError(error) { sessionErrors.push(error); },
    });
    const oldStart = session.start();
    await session.start();
    assert.equal(gpuRequests.length, 1, 'Repeated Start is idempotent');
    session.startedAt -= 2500;
    session.stop();
    const frozen = session.elapsedMs;
    assert(frozen >= 2500);
    assert.equal(session.lastStop.reason, 'button');
    assert.equal(session.lastStop.elapsedMs, frozen);
    assert.equal(session.timer, 0);
    const newStart = session.start();
    gpuRequests.shift().reject(Error('Old initialization failed'));
    await oldStart;
    assert(session.running, 'A stale startup error cannot stop the new run');
    assert.equal(sessionErrors.length, 0);
    gpuRequests.shift().resolve(); await newStart;
    session.startedAt -= 3100;
    session.suspend('document-hidden');
    assert.equal(session.phase, 'suspended');
    assert.equal(session.lastStop.reason, 'document-hidden');
    const lastStop = session.lastStop;
    session.suspend('pagehide');
    assert.equal(session.lastStop, lastStop, 'A later page event preserves the event that stopped the run');
    assert(session.elapsedMs >= 3100);
    await session.start();
    assert(!session.running, 'Suspended sessions cannot start');
    session.resume();
    assert.equal(session.phase, 'idle');
    assert(!session.running, 'Returning to the page does not resume workloads');
    const stops = trace.filter(item => item.endsWith(':stop'));
    assert.deepEqual(stops.slice(-4), ['wake:stop', 'workers:stop', 'neural:stop', 'gpu:stop']);
    const traceLength = trace.length;
    mock.timers.tick(10000);
    assert.equal(trace.length, traceLength, 'No session timer runs after suspension');
    const failedStart = session.start();
    gpuRequests.shift().reject(Error('Current initialization failed'));
    await failedStart;
    assert.equal(session.lastStop.reason, 'startup-error');
    assert.equal(sessionErrors.length, 1);

    const saved = new Map();
    global.sessionStorage = {
      getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
    };
    const history = new RunHistory();
    assert.equal(history.previous, null);
    const snapshot = { running: true, elapsedMs: 125000, lastStop: null };
    history.write(snapshot);
    const afterReload = new RunHistory();
    assert.equal(afterReload.previous.running, true, 'A new document can identify an interrupted active run');
    assert.equal(afterReload.previous.elapsedMs, 125000);
    snapshot.running = false;
    snapshot.lastStop = { reason: 'document-hidden', elapsedMs: 125000 };
    afterReload.write(snapshot);
    const afterCleanStop = new RunHistory();
    assert.equal(afterCleanStop.previous.running, false);
    assert.equal(afterCleanStop.previous.lastStop.reason, 'document-hidden');
    for (let i = 0; i < 100; i++) afterCleanStop.write(snapshot);
    assert.equal(saved.size, 1, 'History stays bounded to one record per tab');
    global.sessionStorage = { getItem() { throw Error('Storage denied for test'); } };
    const deniedHistory = new RunHistory();
    deniedHistory.write(snapshot);
    assert.equal(deniedHistory.error, 'Storage denied for test');

    const window = new EventTarget();
    global.addEventListener = window.addEventListener.bind(window);
    const motion = new EventTarget(); motion.matches = false;
    global.matchMedia = () => motion;
    class Foreground extends EventTarget {
      constructor() {
        super(); this.dataset = {}; this.properties = new Map(); this.captures = new Set();
        this.style = { setProperty: (k, v) => this.properties.set(k, v), removeProperty: k => this.properties.delete(k) };
      }
      hasPointerCapture(id) { return this.captures.has(id); }
      setPointerCapture(id) { this.captures.add(id); }
      releasePointerCapture(id) { this.captures.delete(id); }
    }
    const element = new Foreground();
    const foreground = new ForegroundMotion(element);
    const dispatch = (type, fields = {}) => {
      const event = new Event(type, { cancelable: true });
      Object.assign(event, { isPrimary: true, button: 0, pointerId: 1, clientX: 10, clientY: 10, detail: 1 }, fields);
      element.dispatchEvent(event);
      return event;
    };
    dispatch('pointerdown'); dispatch('pointermove', { clientX: 15 }); dispatch('pointerup');
    assert(!dispatch('click').defaultPrevented, 'A tap still activates the button');
    dispatch('pointerdown'); dispatch('pointermove', { clientX: 200, clientY: 150 });
    assert.equal(foreground.drag.phase, 'dragging');
    assert(element.properties.has('--pull-x'));
    dispatch('pointerup');
    assert.equal(element.properties.size, 0);
    assert(dispatch('click').defaultPrevented, 'Dragging never toggles the workload');
    foreground.blockClick = true;
    assert(!dispatch('click', { detail: 0 }).defaultPrevented, 'Keyboard activation survives drag suppression');
    motion.matches = true;
    dispatch('pointerdown'); dispatch('pointermove', { clientY: 200 });
    assert.equal(foreground.drag, null, 'Reduced motion disables foreground displacement');
    motion.matches = false;
    dispatch('pointerdown'); dispatch('pointermove', { clientY: 200 });
    window.dispatchEvent(new Event('pagehide'));
    assert.equal(foreground.drag, null);
    assert.equal(element.captures.size, 0);
    foreground.destroy();
    dispatch('pointerdown');
    assert.equal(foreground.drag, null, 'Disposed controller detaches input');
    console.log('PASS: session cancellation/timer, wake-lock races/retries/release, drag/tap/keyboard/lifecycle');
  } finally {
    mock.timers.reset();
    mock.restoreAll();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
