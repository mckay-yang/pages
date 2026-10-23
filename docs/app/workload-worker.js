import { simdBinary } from './simd.js?v=0.1.10';

// These loops intentionally do not yield. WorkloadPool stops them by terminating the Worker.
const report = (state, detail) => postMessage({ state, detail });

self.onmessage = async ({ data: { role, seed = 1 } }) => {
  try {
    if (role === 'simd-float' || role === 'simd-integer' || role === 'matrix') {
      const kernel = loadSIMDKernel(role, seed);
      if (kernel) runSIMD(role, seed, kernel);
      if (role !== 'matrix') role = role === 'simd-float' ? 'float' : 'integer';
    }
    if (role === 'crypto') await runCrypto(seed);
    else if (role === 'media') await runMedia();
    else runCPU(role, seed);
  } catch (error) {
    report('failed', error.message);
  }
};

function loadSIMDKernel(role, seed) {
  try {
    const bytes = Uint8Array.from(atob(simdBinary), char => char.charCodeAt(0));
    const module = new WebAssembly.Module(bytes);
    const memory = new WebAssembly.Memory({ initial: role === 'matrix' ? 3 : 2 });
    const { exports } = new WebAssembly.Instance(module, { env: { __linear_memory: memory } });
    if (role === 'matrix') {
      // Each matrix fits one 64 KiB page. Leave address zero unused.
      const matrix = new Float32Array(memory.buffer, 65536, 128 * 128).fill(.01 + seed * .0001);
      const output = new Float32Array(memory.buffer, 131072);
      return round => {
        exports.matrix_kernel(matrix.byteOffset, output.byteOffset);
        const index = round % matrix.length;
        const value = output[index];
        matrix[index] = .01 + (value % .1);
        return value;
      };
    }
    return role === 'simd-float'
      ? (_, checksum) => exports.float_kernel(100000, .5 + (checksum % .25))
      : (_, checksum) => exports.integer_kernel(100000, checksum | 0);
  } catch (error) {
    console.warn('Wasm SIMD unavailable, using JavaScript arithmetic:', error.message);
    return null;
  }
}

function runSIMD(role, seed, kernel) {
  let rounds = 0;
  let checksum = seed;
  let lastReport = -1000;
  while (true) {
    checksum = kernel(rounds, checksum);
    rounds++;
    if (performance.now() - lastReport > 1000) {
      report('running', { role, backend: 'wasm-simd128', rounds, checksum });
      lastReport = performance.now();
    }
  }
}

async function runCrypto(seed) {
  if (!self.crypto?.subtle) {
    report('unavailable', 'Web Crypto unavailable');
    return;
  }
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const data = new Uint8Array(1024 * 1024);
  for (let index = 0; index < data.length; index++) data[index] = (index * 31 + seed) & 255;
  let counter = 0;
  let batches = 0;
  let lastReport = 0;
  let active = true;
  report('running', 'AES-256-GCM + SHA-256; hardware selection belongs to browser');
  async function runLane() {
    while (active) {
      const iv = new Uint8Array(12);
      new DataView(iv.buffer).setBigUint64(4, BigInt(counter++));
      await Promise.all([
        crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data),
        crypto.subtle.digest('SHA-256', data)
      ]);
      if (!active) return;
      batches++;
      if (performance.now() - lastReport > 1000) {
        report('running', { role: 'crypto', batches });
        lastReport = performance.now();
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: 4 }, runLane));
  } finally {
    active = false;
  }
}

function runCPU(role, seed) {
  const size = role === 'memory' ? 1048576 : 65536;
  const floats = new Float64Array(role === 'memory' ? 0 : size);
  const integers = new Uint32Array(role === 'memory' ? size : floats.buffer);
  for (let index = 0; index < floats.length; index++) floats[index] = .01 + ((index + seed) % 997) / 997;
  const source = role === 'memory' ? new Uint32Array(size).fill(seed) : null;
  const matrix = role === 'matrix' ? new Float32Array(128 * 128).fill(.01 + seed * .0001) : null;
  const output = matrix ? new Float32Array(matrix.length) : null;
  const transposed = matrix ? new Float32Array(matrix) : null;
  let checksum = 0;
  let rounds = 0;
  let lastReport = -1000;
  report('running', role);
  while (true) {
    if (role === 'integer') {
      for (let pass = 0; pass < 8; pass++) {
        for (let index = 0; index < integers.length; index++) {
          let value = (integers[index] + index + seed) | 0;
          value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
          value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
          integers[index] = value ^ (value >>> 16);
          checksum = (checksum + integers[index]) | 0;
        }
      }
    } else if (role === 'memory') {
      // One sequential memory lane, followed by independent register arithmetic.
      integers.set(source);
      for (let index = 0; index < size; index++) {
        source[index] = Math.imul(integers[index], 1664525) + 1013904223;
      }
      let x = source[rounds & (size - 1)];
      let y = x ^ 31;
      let z = x ^ 127;
      let w = x ^ 511;
      for (let index = 0; index < 100000; index++) {
        x = Math.imul(x ^ (x >>> 16), 1664525);
        y = Math.imul(y ^ (y >>> 15), 22695477);
        z = Math.imul(z ^ (z >>> 14), 1103515245);
        w = Math.imul(w ^ (w >>> 13), 214013);
      }
      checksum = x ^ y ^ z ^ w;
    } else if (role === 'matrix') {
      // Transposed right operand keeps every 128-element dot product contiguous.
      for (let row = 0; row < 128; row++) {
        for (let col = 0; col < 128; col++) {
          let x = 0;
          let y = 0;
          let z = 0;
          let w = 0;
          for (let k = 0; k < 128; k += 4) {
            x += matrix[row * 128 + k] * transposed[col * 128 + k];
            y += matrix[row * 128 + k + 1] * transposed[col * 128 + k + 1];
            z += matrix[row * 128 + k + 2] * transposed[col * 128 + k + 2];
            w += matrix[row * 128 + k + 3] * transposed[col * 128 + k + 3];
          }
          output[row * 128 + col] = x + y + z + w;
        }
      }
      checksum = output[rounds & 16383];
      const changed = rounds & 16383;
      const value = .01 + (checksum % .1);
      matrix[changed] = value;
      transposed[(changed & 127) * 128 + (changed >>> 7)] = value;
    } else {
      for (let pass = 0; pass < 4; pass++) {
        for (let index = 0; index < size; index++) {
          let x = floats[index];
          const y = floats[(index + 7919) & 65535];
          x = Math.sin(x + y) * Math.cos(x * .37) + Math.sqrt(Math.abs(y) + 1e-8);
          floats[index] = x / (1.00001 + Math.abs(x) * 1e-5);
          checksum += floats[index] * 1e-9;
        }
      }
    }
    rounds++;
    const now = performance.now();
    if (now - lastReport > 1000) {
      report('running', { role, rounds, checksum });
      lastReport = now;
    }
  }
}

async function runMedia() {
  if (!self.VideoEncoder || !self.VideoDecoder || !self.VideoFrame || !self.OffscreenCanvas) {
    report('unavailable', 'WebCodecs / OffscreenCanvas unavailable');
    return;
  }

  // Each decoded frame frees a slot immediately. Count the whole pipeline,
  // including frames held by a codec after its input queue has drained.
  const capacity = 8;
  let phase = 'initializing';
  let encoder;
  let decoder;
  let submitted = 0;
  let encoded = 0;
  let decoded = 0;
  let lastReport = 0;
  let scheduled = false;
  const channel = new MessageChannel();

  function fail(error) {
    if (phase === 'failed') return;
    phase = 'failed';
    channel.port1.close();
    channel.port2.close();
    if (encoder && encoder.state !== 'closed') encoder.close();
    if (decoder && decoder.state !== 'closed') decoder.close();
    report('failed', error.message);
  }

  function schedule() {
    if (scheduled || phase !== 'decoding') return;
    scheduled = true;
    channel.port2.postMessage(0);
  }

  function progress() {
    if (performance.now() - lastReport > 1000) {
      report('running', { encoded, decoded, queued: encoded - decoded, pending: submitted - encoded });
      lastReport = performance.now();
    }
  }

  try {
    const config = await supportedMediaConfig();
    if (!config) {
      channel.port1.close();
      channel.port2.close();
      report('unavailable', 'H.264 encoder unavailable');
      return;
    }
    decoder = new VideoDecoder({
      output(frame) {
        frame.close();
        if (phase === 'failed') return;
        decoded++;
        progress();
        schedule();
      },
      error: fail
    });
    encoder = new VideoEncoder({
      error: fail,
      output(chunk, metadata) {
        if (phase === 'failed') return;
        try {
          encoded++;
          if (metadata.decoderConfig && decoder.state === 'unconfigured') {
            decoder.configure({
              ...metadata.decoderConfig,
              hardwareAcceleration: 'prefer-hardware',
              optimizeForLatency: true
            });
          }
          if (decoder.state !== 'configured') throw new Error('Missing decoder configuration');
          decoder.decode(chunk);
          // Only drain explicitly if the decoder is holding every slot.
          if (encoded - decoded === capacity) {
            phase = 'flushing';
            decoder.flush().then(() => {
              if (phase === 'failed') return;
              phase = 'decoding';
              schedule();
            }, fail);
          }
        } catch (error) {
          fail(error);
        }
      }
    });
    encoder.configure(config);
    const canvas = new OffscreenCanvas(config.width, config.height);
    const context = canvas.getContext('2d');
    const texture = new OffscreenCanvas(128, 128);
    const textureContext = texture.getContext('2d');
    if (!context || !textureContext) throw new Error('Media canvas unavailable');
    const image = textureContext.createImageData(128, 128);
    let noise = 1234567;
    for (let index = 0; index < image.data.length; index += 4) {
      noise ^= noise << 13;
      noise ^= noise >>> 17;
      noise ^= noise << 5;
      image.data[index] = noise & 255;
      image.data[index + 1] = (noise >>> 8) & 255;
      image.data[index + 2] = (noise >>> 16) & 255;
      image.data[index + 3] = 255;
    }
    textureContext.putImageData(image, 0, 0);
    const pattern = context.createPattern(texture, 'repeat');
    function pump() {
      try {
        while (phase === 'decoding' && submitted - decoded < capacity) {
          const offset = submitted & 127;
          context.setTransform(1, 0, 0, 1, offset, offset);
          context.fillStyle = pattern;
          context.fillRect(-128, -128, config.width + 256, config.height + 256);
          context.setTransform(1, 0, 0, 1, 0, 0);
          const frame = new VideoFrame(canvas, {
            timestamp: Math.round(submitted * 1000000 / config.framerate)
          });
          try {
            encoder.encode(frame, { keyFrame: true });
            submitted++;
          } finally {
            frame.close();
          }
        }
      } catch (error) {
        fail(error);
      }
    }

    channel.port1.onmessage = () => {
      scheduled = false;
      pump();
    };
    phase = 'decoding';
    report('initializing', 'Local noisy H.264 encode/decode, bounded queues and no frame dropping');
    schedule();
  } catch (error) {
    fail(error);
  }
}

async function supportedMediaConfig() {
  for (const candidate of [
    { codec: 'avc1.64002a', width: 1920, height: 1080, bitrate: 24000000, framerate: 60 },
    { codec: 'avc1.420028', width: 1920, height: 1080, bitrate: 16000000, framerate: 30 }
  ]) {
    const supported = await VideoEncoder.isConfigSupported({
      ...candidate,
      hardwareAcceleration: 'prefer-hardware',
      latencyMode: 'realtime',
      avc: { format: 'avc' }
    });
    if (supported.supported) return supported.config;
  }
  return null;
}
