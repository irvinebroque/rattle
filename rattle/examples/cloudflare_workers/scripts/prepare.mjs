import { appendFileSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

const format = "../zlib/format";
const destination = process.argv[2];
for (const name of ["adler32", "inflate", "frames"]) {
  const dir = `${destination}/${name}`;
  const copy = (file) => {
    const source = readFileSync(`${format}/${file}`, "utf8");
    writeFileSync(`${dir}/${file}`, source.replaceAll("Rattle.format.", `Rattle.${name}.`));
  };
  for (const folder of ["src", "specs", "proofs", "proofs/Invariants"]) {
    mkdirSync(`${dir}/${folder}`, { recursive: true });
  }
  if (name === "adler32") {
    for (const file of [
      "src/adler32.rt",
      "specs/Adler32.antt",
      "proofs/Adler32.antt",
      "proofs/Invariants/Adler32.antt",
    ])
      copy(file);
    writeFileSync(`${dir}/specs/Lib.antt`, "pub mod Adler32\n");
    cpSync("programs/Adapter.antt", `${dir}/proofs/Invariants/Adapter.antt`);
    writeFileSync(
      `${dir}/proofs/Invariants.antt`,
      "pub mod Adler32\npub mod Adapter\npub from Adler32 use *\npub from Adapter use *\n",
    );
    writeFileSync(
      `${dir}/proofs/Lib.antt`,
      "pub mod Adler32\npub from Rattle.core.specs.Lemmas.Auto use with_powers as default_tactic\n",
    );
  } else {
    for (const file of readdirSync(format, { recursive: true })) {
      if (!/\.(antt|rt)$/.test(file) || file === "src/lib.rt") continue;
      mkdirSync(`${dir}/${file.slice(0, file.lastIndexOf("/"))}`, { recursive: true });
      copy(file);
    }
    if (name === "frames") {
      cpSync("programs/Frames.antt", `${dir}/proofs/Invariants/Frames.antt`);
      appendFileSync(`${dir}/proofs/Invariants.antt`, "\npub mod Frames\npub from Frames use *\n");
    }
  }
  cpSync(`programs/${name}.rt`, `${dir}/src/main.rt`);
}
