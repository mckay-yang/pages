/** Optional WebNN workload. Each start owns its graph, tensors and context. */
export class NeuralWorkload {
  constructor() {
    this.session = 0;
    this.resource = null;
    this.status = 'idle';
  }

  async start() {
    this.stop();
    if (!navigator.ml?.createContext || !globalThis.MLGraphBuilder) {
      this.status = 'unavailable';
      return;
    }

    const session = this.session;
    const current = () => session === this.session;
    let resource;
    this.status = 'initializing';
    try {
      const context = await navigator.ml.createContext({
        powerPreference: 'high-performance',
        accelerated: true
      });
      resource = { context, graph: null, tensors: [], closed: false };
      if (!current()) return;
      this.resource = resource;

      const builder = new MLGraphBuilder(context);
      const descriptor = { dataType: 'float32', shape: [512, 512] };
      const a = builder.input('a', descriptor);
      const b = builder.input('b', descriptor);
      let activation = a;
      for (let layer = 0; layer < 4; layer++) {
        activation = builder.relu(builder.matmul(activation, b));
      }

      const graph = await builder.build({ output: activation });
      if (!current()) {
        graph.destroy();
        return;
      }
      resource.graph = graph;
      for (let index = 0; index < 4; index++) {
        const tensor = await context.createTensor({
          ...descriptor,
          writable: index < 2,
          readable: index >= 2
        });
        if (!current()) {
          tensor.destroy();
          return;
        }
        resource.tensors.push(tensor);
      }

      const [left, right, ...outputs] = resource.tensors;
      const input = new Float32Array(512 * 512);
      for (let index = 0; index < input.length; index++) input[index] = ((index % 127) - 63) / 128;
      context.writeTensor(left, input);
      context.writeTensor(right, input);
      this.status = 'running';
      // Keep a second dispatch in flight while the first result is read back.
      await Promise.all(outputs.map(async output => {
        while (current() && !resource.closed) {
          context.dispatch(graph, { a: left, b: right }, { output });
          await context.readTensor(output);
        }
      }));
    } catch (error) {
      if (current()) {
        this.status = 'failed';
        console.warn('WebNN workload:', error.message);
      }
    } finally {
      // Late initialization can release its own resources, never a newer run's.
      if (this.resource === resource) this.resource = null;
      closeResources(resource);
    }
  }

  stop() {
    this.session++;
    closeResources(this.resource);
    this.resource = null;
    if (this.status === 'running' || this.status === 'initializing') this.status = 'stopped';
  }
}

function closeResources(resource) {
  if (!resource || resource.closed) return;
  resource.closed = true;
  for (const item of [...resource.tensors, resource.graph, resource.context]) {
    try {
      item?.destroy();
    } catch (error) {
      // A failed destroy must not prevent the remaining GPU resources being released.
      console.warn('WebNN cleanup:', error.message);
    }
  }
}
