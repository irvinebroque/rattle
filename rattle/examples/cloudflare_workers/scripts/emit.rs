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
    let module = compiler.build(main)?;
    eprintln!("{}", rattle_wasm::report::summary(&compiler, &module));
    if !compiler.unsupported.is_empty() {
        return Err(String::from("The backend would emit traps. Remove the unsupported operations listed above."));
    }
    fs::write("program.wasm", module.wasm.as_slice())
        .map_err(|_| String::from("Cannot write program.wasm; check the output directory permissions."))
}
