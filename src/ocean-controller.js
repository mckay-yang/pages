// Standalone canvas adapter for stackedlol/ascii-sharks.
// Load ocean.js, then create new AsciiOcean(canvas). No application DOM is required.
class AsciiOcean {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new AsciiRenderer(canvas);
    this.world = new World();
    this.renderer.setFontFamily('ui-monospace, SFMono-Regular, Menlo, monospace');

    // running is the playback intent. Context loss and reduced motion suspend
    // frames without changing that intent. destroy permanently ends this instance.
    this.running = false;
    this.fullSpeed = false;
    this.contextLost = false;
    this.destroyed = false;
    this.raf = 0;
    this.last = 0;
    this.press = null;
    this.diagnostics = { contextLosses: 0, contextRestores: 0, frames: 0, splashes: 0 };
    this.motion = matchMedia('(prefers-reduced-motion: reduce)');
    this.events = new AbortController();

    const listen = (target, type, handler, options = {}) => {
      target.addEventListener(type, handler, { ...options, signal: this.events.signal });
    };
    listen(canvas, 'contextlost', () => {
      // Preventing this 2D event would disable automatic restoration.
      this.contextLost = true;
      this.diagnostics.contextLosses++;
      this.cancelFrame();
    });
    listen(canvas, 'contextrestored', () => {
      this.contextLost = false;
      this.diagnostics.contextRestores++;
      this.resize(true);
      this.schedule();
    });
    listen(this.motion, 'change', () => {
      this.cancelFrame();
      this.world.pointer.active = false;
      this.press = null;
      this.schedule();
    });

    // Observe the window so a transparent foreground can sit above the canvas.
    // Coordinates are local to the canvas, including when embedded in another page.
    listen(window, 'pointermove', event => this.movePointer(event), { passive: true });
    listen(window, 'pointerdown', event => this.pressPointer(event), { passive: true });
    listen(window, 'pointerup', event => this.releasePointer(event), { passive: true });
    listen(window, 'pointercancel', () => { this.press = null; }, { passive: true });
    listen(window, 'blur', () => {
      this.press = null;
      this.world.pointer.active = false;
    });
    listen(window, 'resize', () => this.resize());
    if (window.visualViewport) listen(window.visualViewport, 'resize', () => this.resize());
    listen(document, 'visibilitychange', () => this.syncVisibility());
    listen(window, 'pagehide', () => this.stop());
    listen(window, 'pageshow', () => this.syncVisibility());

    this.resize();
    this.syncVisibility();
  }

  get status() {
    if (this.destroyed) return 'destroyed';
    if (!this.running) return 'stopped';
    if (this.contextLost) return 'context-lost';
    if (this.motion.matches) return 'reduced-motion';
    return 'playing';
  }

  syncVisibility() {
    if (document.visibilityState === 'visible') this.start();
    else this.stop();
  }

  pointerPosition(event) {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    return { x, y, inside: x >= 0 && y >= 0 && x <= rect.width && y <= rect.height };
  }

  movePointer(event) {
    if (this.press?.id === event.pointerId && Math.hypot(event.clientX - this.press.x, event.clientY - this.press.y) > 8) {
      this.press = null;
    }
    const point = this.pointerPosition(event);
    this.world.pointer.x = point.x;
    this.world.pointer.y = point.y;
    this.world.pointer.active = this.status === 'playing' && point.inside && event.pointerType !== 'touch' && event.buttons === 0;
  }

  pressPointer(event) {
    const point = this.pointerPosition(event);
    const eligible = this.status === 'playing' && point.inside && event.isPrimary && event.button === 0 && !event.target.closest('button');
    this.press = eligible ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
  }

  releasePointer(event) {
    const press = this.press;
    this.press = null;
    if (press?.id !== event.pointerId || this.status !== 'playing') return;
    const point = this.pointerPosition(event);
    if (point.inside && Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 8) {
      this.world.splash(point.x, point.y);
      this.diagnostics.splashes++;
    }
  }

  resize(force = false) {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const dpr = Math.min(devicePixelRatio || 1, 1.5);
    if (this.destroyed || this.contextLost || !width || !height) return;
    if (!force && width === this.width && height === this.height && dpr === this.dpr) return;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    const first = this.world.width === 0;
    this.renderer.resize(width, height, dpr);
    // Safari viewport changes preserve the animals and simulation progress.
    this.world.resize(width, height, this.renderer.cellWidth, this.renderer.cellHeight);
    if (first) for (let i = 0; i < 120; i++) this.world.step(1 / 60);
    this.renderer.render(this.world, 0);
    this.diagnostics.frames++;
  }

  schedule() {
    if (this.raf || this.status !== 'playing') return;
    this.raf = requestAnimationFrame(now => {
      this.raf = 0;
      if (this.status !== 'playing') return;
      if (!this.last) this.last = now;
      const elapsed = now - this.last;
      const interactive = this.fullSpeed || this.world.ripples.length > 0;
      if (elapsed > 0 && (interactive || elapsed >= 50)) {
        const dt = Math.min(elapsed / 1000, 0.1);
        this.last = now;
        // Subdivide slow frames, but never accelerate the fish on 120 Hz displays.
        const steps = Math.ceil(dt * 60);
        for (let i = 0; i < steps; i++) this.world.step(dt / steps);
        this.renderer.render(this.world, dt);
        this.diagnostics.frames++;
      }
      this.schedule();
    });
  }

  cancelFrame() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.last = 0;
  }

  start() {
    if (this.destroyed || this.running) return;
    this.running = true;
    this.last = 0;
    this.schedule();
  }

  stop() {
    this.running = false;
    this.cancelFrame();
    this.world.pointer.active = false;
    this.press = null;
  }

  destroy() {
    if (this.destroyed) return;
    this.stop();
    this.destroyed = true;
    this.events.abort();
  }
}

window.AsciiOcean = AsciiOcean;
