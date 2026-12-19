import { readFileSync, writeFileSync } from "node:fs";

const path = "build/platform.mjs";
const generated = readFileSync(path, "utf8");
const end = ";return Module}export default Module;";
const hook = ';Module["usePlatform"]';
const offset = generated.includes(hook) ? generated.indexOf(hook) : generated.indexOf(end);
if (offset < 0 || !generated.includes("var nodeSockHelpers=") || !generated.includes('var fs=require("node:fs")')) {
  throw new Error("Emscripten runtime layout changed. Check NODEFS and NODERAWSOCKETS before linking.");
}
const hooks = `${hook} = (filesystem, network) => {
  if (filesystem) fs = filesystem;
  if (network) {
    nodeSockHelpers.netModule = network;
    nodeSockHelpers.bindHandle = () => {};
  }
}`;
writeFileSync(path, generated.slice(0, offset) + hooks + end + "\n" + readFileSync("programs/bind.mjs", "utf8"));
