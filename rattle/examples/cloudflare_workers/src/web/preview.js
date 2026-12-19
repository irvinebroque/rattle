const scene = WebAssembly.compileStreaming(fetch("/scene.wasm"));

self.onmessage = async ({ data: [light, quality] }) => {
  const width = quality === 2 ? 1280 : 320;
  const pixels = new ImageData(width, width * 5 / 8);
  let cursor = 0;
  let memory;
  const fail = () => { throw new Error("Rattle could not render the local frame."); };
  try {
    const { exports } = new WebAssembly.Instance(await scene, {
      sys: {
        read(fd, pointer, size) {
          if (fd !== 0n || size !== 2n) fail();
          new Uint8Array(memory.buffer, Number(pointer), 2).set([light, quality]);
          return 2n;
        },
        write(fd, pointer, size) {
          if (fd !== 1n || size !== BigInt(width * 3)) fail();
          const rgb = new Uint8Array(memory.buffer, Number(pointer), Number(size));
          for (let index = 0; index < rgb.length; index += 3) {
            pixels.data[cursor++] = rgb[index];
            pixels.data[cursor++] = rgb[index + 1];
            pixels.data[cursor++] = rgb[index + 2];
            pixels.data[cursor++] = 255;
          }
          return size;
        },
        report: (_pointer, size) => size,
      },
      rattle: { abort: fail, trap: fail, remainder: (left, right) => left % right },
    });
    memory = exports.memory;
    if (exports._start() !== 0 || cursor !== pixels.data.length) fail();
    self.postMessage(pixels, [pixels.data.buffer]);
  } catch {
    self.postMessage(null);
  }
};
