import { WorkloadPool } from './workloads.js?v=0.1.10';
import { NeuralWorkload } from './neural.js?v=0.1.10';
import { GpuWorkload } from './gpu.js?v=0.1.10';
import { ScreenWakeLock } from './wake-lock.js';
import { BurnSession } from './session.js';
import { ForegroundMotion } from './foreground.js';
import { RunHistory } from './run-history.js';

const toggle = document.getElementById('toggle');
const elapsed = document.getElementById('elapsed');
const ocean = new window.AsciiOcean(document.getElementById('ocean-canvas'));
const runHistory = new RunHistory();
new ForegroundMotion(document.querySelector('main'));

function showError(error) {
  console.error(error);
  toggle.title = error instanceof Error ? error.message : String(error);
}

const session = new BurnSession({
  workers: new WorkloadPool(),
  neural: new NeuralWorkload(),
  gpu: new GpuWorkload({ canvas: document.getElementById('gpu-canvas'), onError: showError }),
  wake: new ScreenWakeLock(showError),
  onError: showError,
  onChange: renderControls,
});

function renderControls() {
  runHistory.write(session);
  ocean.fullSpeed = session.running;
  toggle.dataset.running = String(session.running);
  toggle.setAttribute('aria-pressed', String(session.running));
  toggle.setAttribute('aria-label', session.running ? '停止耗电' : '开始耗电');
  const seconds = Math.floor(session.elapsedMs / 1000);
  elapsed.textContent = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

function resume() {
  if (document.visibilityState !== 'visible') return;
  session.resume();
  session.gpu.resize();
  session.wake.refresh();
}

toggle.addEventListener('click', () => {
  if (session.running) session.stop();
  else {
    toggle.removeAttribute('title');
    session.start();
  }
});
addEventListener('error', event => showError(event.error || event.message));
addEventListener('unhandledrejection', event => showError(event.reason));
addEventListener('resize', () => session.gpu.resize());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') resume();
  else session.suspend('document-hidden');
});
addEventListener('pagehide', () => session.suspend('pagehide'));
addEventListener('pageshow', resume);
addEventListener('focus', resume);
addEventListener('orientationchange', resume);
window.visualViewport?.addEventListener('resize', resume);
for (const event of ['pointerup', 'touchend', 'click', 'keydown']) {
  document.addEventListener(event, () => session.wake.refresh());
}
if (document.visibilityState !== 'visible') session.suspend('document-hidden');

// Keep console diagnostics independent of the minimal visible interface.
Object.defineProperty(window, 'burnDiagnostics', {
  get: () => structuredClone({
    running: session.running,
    phase: session.phase,
    visible: document.visibilityState === 'visible',
    elapsedMs: session.elapsedMs,
    lastStop: session.lastStop,
    previousDocument: runHistory.previous,
    runHistoryError: runHistory.error,
    workers: session.workers.diagnostics,
    neural: session.neural.status,
    wake: session.wake.status,
    ...session.gpu.diagnostics,
    ocean: ocean.diagnostics,
  }),
});
