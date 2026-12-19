import server from "../server/src/main.rt?raw";
import build from "../build/evidence.json";
import cat from "../../../tests/programs/cat/src/main.rt?raw";
import head from "../../../tests/programs/head/src/main.rt?raw";
import adler32 from "../../zlib/format/src/adler32.rt?raw";
import inflate from "../../zlib/format/src/zlib.rt?raw";
import scene from "../programs/scene.rt?raw";
import cp from "../../../tests/programs/cp/src/main.rt?raw";
import durable from "../../../tests/programs/replace/durable/src/main.rt?raw";
import frames from "../programs/frames.rt?raw";
import benchmarks from "../benchmarks.json";

export const catalog = { ...build, source: { server, cat, head, adler32, inflate, scene, cp, frames, durable }, benchmarks };
