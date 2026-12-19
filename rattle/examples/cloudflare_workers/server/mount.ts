import { LocalDOFilesystem } from "durable-object-fs/local";
import { mount, withMounts } from "worker-fs-mount";
import * as fs from "worker-fs-mount/fs-sync";
export { fs };

const filesystem = {
  ...fs,
  openSync(path: string, flags: number, mode = 0o666) {
    return fs.openSync(path, flags, mode & 0o7777);
  },
  chmodSync(path: string, mode: number) {
    const descriptor = fs.openSync(path, "r");
    try {
      fs.fchmodSync(descriptor, mode & 0o7777);
    } finally {
      fs.closeSync(descriptor);
    }
  },
};

export const root = "/volume";
export type Volume = { root: string; fs: typeof filesystem; sync: () => Promise<void> };

export function onVolume<T>(storage: DurableObjectStorage, operation: (volume: Volume) => T) {
  return withMounts(() => {
    mount(root, new LocalDOFilesystem(storage));
    return operation({ root, fs: filesystem, sync: () => storage.sync() });
  });
}
