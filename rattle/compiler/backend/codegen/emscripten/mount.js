// Emscripten --post-js, scoped to one module instance.
Module['configure'] = (volume, network, record) => {
  Module['record'] = record;
  fs = volume.fs;
  NODEFS.stream_ops.fsync = stream => NODEFS.tryFSOperation(() => {
    fs.fsyncSync(stream.nfd);
    return 0;
  });
  FS.mkdir('/work');
  FS.mount(NODEFS, {root: volume.root}, '/work').mode |= 0o100;
  FS.chdir('/work');
  Module['beforeSend'] = volume.sync;

  // Workers dispatches by port. It has no libuv BoundSocket to adopt.
  if (network) {
    nodeSockHelpers.netModule = network;
    nodeSockHelpers.bindHandle = (sock, address, port) => {
      sock.saddr = address;
      sock.sport = port;
      sock.bound = {port};
    };
  }
};
