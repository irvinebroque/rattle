use crate::*;
use mir::IntTy;

fn scalar(ty: Ty) -> &'static str {
    match ty {
        Ty::Int(IntTy::U32) => "u32",
        Ty::Int(IntTy::I32) => "i32",
        Ty::Int(IntTy::U64) => "u64",
        Ty::Int(IntTy::I64) => "i64",
        _ => panic!("unsupported Wasm export type {ty:?}; expected i32, u32, i64 or u64"),
    }
}

pub fn wrappers(krate: String, native: bool, names: Vec<String>) {
    let bytes = fs::read("signatures").unwrap();
    let (header, rest) = file_header::Header::split(&bytes).unwrap();
    assert!(header.kind == b"mir");
    let (_, rest) = file_header::split_versions(rest).unwrap();
    let size = encoding::to_bytes(&CompilationConfig::default()).len();
    let (config, rest) = rest.split_at(size);
    assert!(encoding::from_bytes::<CompilationConfig>(config).is_ok());
    let Ok(((bodies, _), _)) = encoding::from_bytes::<(Unit, IdVec<(), Name>)>(rest) else {
        panic!("cannot decode library signatures");
    };
    let bodies = bodies.into_vec();
    let mut source = String::new();
    let mut driver = String::from("#[unconfined]\nfn main() {\nlet mut arguments = std::env::args().skip(1);\nwhile let Some(task) = arguments.next() {\nmatch task.as_str() {\n");
    for name in names {
        let path = format!("{krate}::{name}");
        let Some((_, (_, packed))) = bodies
            .iter()
            .find(|(_, (candidate, _))| candidate.as_str() == path)
        else {
            panic!("no top-level function {path}");
        };
        let function = packed.get();
        assert!(
            function.generics.parameter_count == 0,
            "cannot export generic function {path}"
        );
        let mut params = Vec::new();
        let mut args = Vec::new();
        let mut reads = Vec::new();
        for ty in function.parameters {
            let arg = format!("arg{}", args.len());
            params.push(format!("{arg}: {}", scalar(ty)));
            reads.push(format!(
                "arguments.next().unwrap().parse::<{}>().unwrap()",
                scalar(ty)
            ));
            args.push(arg);
        }
        source.push_str(&format!(
            "fn {name}({}) -> {} {{ {path}({}) }}\n",
            params.join(", "),
            scalar(function.result),
            args.join(", ")
        ));
        driver.push_str(&format!(
            "\"{name}\" => {{ let value = crate::{name}({}); println!(\"{{value}}\"); }},\n",
            reads.join(", ")
        ));
    }
    if native {
        source.push_str(&driver);
        source.push_str("_ => panic!(\"unknown export\"),\n}\n}\n}\n");
    } else {
        source.push_str("fn main() -> u8 { 0 }\n");
    }
    fs::write("main.rt", source.as_bytes()).unwrap();
}

pub fn roots(functions: &Functions, names: &[String]) -> Vec<Instance> {
    let mut roots = Vec::new();
    for name in names {
        let id = ItemId::root("wasm_exports").child(name);
        let (path, _) = functions.get(&id).expect("missing checked Wasm wrapper");
        assert!(path.as_str() == format!("wasm_exports::{name}"));
        roots.push((id, Vec::new()));
    }
    roots
}
