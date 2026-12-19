use base::{IdVec, ItemId, Name};
use limits::CompilationConfig;
use mir::{PackedDeclaration, PackedFunction};
use object::Rope;
use rattle_wasm::compiler::{Compiler, Options};
use rattle_wasm::program::Program;
use std::fs;

type Items<T> = IdVec<(), (ItemId, (Name, T))>;
type Unit = (Items<PackedFunction>, Items<PackedDeclaration>);
type VerdictMir = ((CompilationConfig, ItemId), (IdVec<(), Unit>, Rope));

fn main() -> Result<(), String> {
    let bytes = fs::read("program.mir").map_err(|_| String::from("Missing program.mir; run the proof step first."))?;
    let Ok(((limits, main), (units, _))) = encoding::from_bytes::<VerdictMir>(&bytes) else {
        return Err(String::from("Cannot decode program.mir; rebuild with the pinned Rattle version."));
    };
    let mut program = Program::new(limits);
    for (functions, declarations) in units.into_vec() {
        for (id, (name, item)) in functions.into_vec() {
            program.add_function(id, name.as_str(), item);
        }
        for (id, (name, item)) in declarations.into_vec() {
            program.add_declaration(id, name.as_str(), item);
        }
    }
    let mut compiler = Compiler::new(&program, Options::new());
    let mut module = compiler.build(main)?;
    if compiler.census.get(&String::from("rvalue MulAdd")).is_some() {
        return Err(String::from("The Wasm backend rounds MulAdd twice. Use the native target for fused arithmetic."));
    }
    if let Ok(limit) = fs::read_to_string("/project/.tools/pages") {
        let pages = limit.parse::<u32>().map_err(|_| String::from("Invalid page limit."))?;
        if pages < compiler.module.memory_pages {
            return Err(String::from("Initial memory exceeds the cap. Increase --memory-mib."));
        }
        compiler.module.memory_max_pages = pages;
        module.wasm = compiler.module.finish(compiler.import_count);
    }
    eprintln!("{}", rattle_wasm::report::summary(&compiler, &module));
    if !compiler.unsupported.is_empty() {
        return Err(String::from("The backend would emit traps. Remove the unsupported operations listed above."));
    }
    fs::write("program.wasm", module.wasm.as_slice())
        .map_err(|_| String::from("Cannot write program.wasm; check the output directory permissions."))
}
