// Only the foreground follows a drag; the ocean keeps its own fixed viewport.
export class ForegroundMotion {
  constructor(element) {
    this.element = element;
    this.motion = matchMedia('(prefers-reduced-motion: reduce)');
    this.drag = null;
    this.blockClick = false;
    this.events = new AbortController();
    const options = { signal: this.events.signal };

    element.addEventListener('pointerdown', event => this.begin(event), options);
    element.addEventListener('pointermove', event => this.move(event), options);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      element.addEventListener(type, event => {
        if (this.drag?.id === event.pointerId) this.reset();
      }, options);
    }
    element.addEventListener('click', event => {
      // Keep keyboard activation, but never turn a completed drag into a click.
      if (!this.blockClick || event.detail === 0) return;
      this.blockClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, { ...options, capture: true });
    this.motion.addEventListener('change', () => this.reset(), options);
    for (const type of ['blur', 'pagehide', 'resize']) {
      addEventListener(type, () => this.reset(), options);
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') this.reset();
    }, options);
  }

  begin(event) {
    if (!event.isPrimary) {
      this.blockClick = true;
      this.reset();
      return;
    }
    this.blockClick = false;
    if (event.button !== 0 || this.motion.matches) return;
    this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, phase: 'pressed' };
  }

  move(event) {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (drag.phase === 'pressed' && Math.hypot(dx, dy) <= 8) return;
    drag.phase = 'dragging';
    this.blockClick = true;
    this.element.dataset.dragging = 'true';
    if (!this.element.hasPointerCapture(event.pointerId)) this.element.setPointerCapture(event.pointerId);
    const pull = (distance, limit) => Math.sign(distance) * limit * (1 - Math.exp(-Math.abs(distance) / (limit * 2)));
    this.element.style.setProperty('--pull-x', pull(dx, 48) + 'px');
    this.element.style.setProperty('--pull-y', pull(dy, 80) + 'px');
  }

  reset() {
    const drag = this.drag;
    this.drag = null;
    this.element.dataset.dragging = 'false';
    this.element.style.removeProperty('--pull-x');
    this.element.style.removeProperty('--pull-y');
    if (drag && this.element.hasPointerCapture(drag.id)) this.element.releasePointerCapture(drag.id);
  }

  destroy() {
    this.events.abort();
    this.reset();
  }
}
