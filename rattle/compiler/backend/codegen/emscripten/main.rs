//! Experimental checked MIR to C translation for Emscripten.
//!
//! Values are passed by value in containers of the MIR size. The C compiler
//! never chooses a Rattle field offset, enum tag or pointer width. Aggregate
//! reads and writes use memcpy so even unaligned projections are legal.
mod data;
mod direct;
mod dispatch;
mod exports;
use dispatch::Slot;
mod ops;
mod values;
mod vector;
// Read the compiler's checked verdict. Only lower instances reachable from the entry point.
use base::{IdVec, ItemId, Name};
use layout::{Concrete, Environment, ItemMap, Types, View};
use limits::CompilationConfig;
use mir::{
    Body, Declaration, Entry, FunctionRef, GenericArg, Generics, Operand, PackedDeclaration,
    PackedFunction, Place, Projection, Rvalue, Statement, Ty,
};
use object::Rope;
use std::collections::HashMap;
use std::fs;

type Items<T> = IdVec<(), (ItemId, (Name, T))>;
type Unit = (Items<PackedFunction>, Items<PackedDeclaration>);
type Verdict = ((CompilationConfig, ItemId), (IdVec<(), Unit>, Rope));
type Instance = (ItemId, Vec<Concrete>);
type Functions = HashMap<ItemId, (Name, PackedFunction)>;

struct Module<'a> {
    types: Types<'a>,
    functions: Vec<Instance>,
    data: Vec<ItemId>,
    tables: Vec<Concrete>,
    opened_at: Option<usize>,
    slots: Vec<Slot>,
    sizes: Vec<u64>,
    inputs: bool,
    threads: bool,
    storage: Vec<(u64, u64, bool)>,
    declarations: String,
    code: String,
    init: String,
}

fn intern<T: PartialEq>(table: &mut Vec<T>, item: T) -> usize {
    for (index, old) in table.iter().enumerate() {
        if *old == item {
            return index;
        }
    }
    table.push(item);
    table.len() - 1
}

struct Frame {
    env: Environment,
    locals: Vec<Concrete>,
    labels: Vec<usize>,
    serial: usize,
}

impl Frame {
    fn resolve(&self, ty: Ty) -> Concrete {
        self.env.resolve(ty).unwrap()
    }

    fn argument(&self, arg: GenericArg) -> Concrete {
        match arg {
            GenericArg::Known(i) => self.env.lookup(i).unwrap(),
            _ => panic!("unsupported dynamic argument {arg:?}"),
        }
    }

    fn ty(&self, op: Operand) -> Concrete {
        match op {
            Operand::Copy(n) => self.locals[n as usize],
            Operand::Constant(t, _) | Operand::WideConstant(t, _) => self.resolve(t),
        }
    }
}

impl Module<'_> {
    fn function(&mut self, frame: &Frame, call: FunctionRef<'_>) -> usize {
        let (id, mut args, rest) = match call {
            FunctionRef::Function(id, rest) => (id, Vec::new(), rest),
            FunctionRef::Method(arg, trait_id, index, rest) => {
                let (id, args) = self
                    .types
                    .method(frame.argument(arg), trait_id, index)
                    .unwrap();
                (id, args, rest)
            }
            other => panic!("unsupported call {other:?}"),
        };
        for arg in rest {
            args.push(frame.argument(arg));
        }
        intern(&mut self.functions, (id, args))
    }

    fn frame(&mut self, index: usize, generics: &Generics) -> Frame {
        let env = self
            .types
            .instantiate(generics, &self.functions[index].1)
            .unwrap();
        Frame {
            env,
            locals: Vec::new(),
            labels: Vec::new(),
            serial: 0,
        }
    }

    fn emit(&mut self, index: usize, packed: &PackedFunction, export: Option<&String>) {
        let f = packed.get();
        let mut frame = self.frame(index, &f.generics);
        let linkage = match export {
            Some(name) => format!("__attribute__((export_name(\"{name}\")))"),
            None => String::from("static"),
        };
        let mut signature = format!(
            "{linkage} {} f{index}(",
            self.ctype(frame.resolve(f.result))
        );
        for ty in f.parameters {
            let n = frame.locals.len();
            if n != 0 {
                signature.push_str(", ");
            }
            let t = frame.resolve(ty);
            signature.push_str(&format!("{} v{n}", self.ctype(t)));
            frame.locals.push(t);
        }
        if frame.locals.is_empty() {
            signature.push_str("void");
        }
        signature.push_str(")");
        self.declarations.push_str(&format!("{signature};\n"));
        self.code.push_str(&format!("{signature} {{\n"));
        self.variables(&mut frame, f.variables);
        if let Entry::Resume(tag, local, count) = f.entry {
            // The future stores its state between polls. MIR places every
            // resume point outside temporary storage, so a direct jump is safe.
            let value = self.rvalue(&frame, frame.locals[local as usize], Rvalue::Load(tag));
            self.code
                .push_str(&format!("v{local} = {value};\nswitch (v{local}) {{\n"));
            for label in 0..count {
                self.code
                    .push_str(&format!("case {label}: goto resume_{label};\n"));
            }
            self.code.push_str("default: rattle_abort(0);\n}\n");
        }
        self.body(&mut frame, f.body);
        self.code.push_str("__builtin_trap();\n}\n");
    }

    fn variables(&mut self, frame: &mut Frame, variables: mir::List<'_, Ty>) {
        for ty in variables {
            let n = frame.locals.len();
            let t = frame.resolve(ty);
            let c = self.ctype(t);
            self.code.push_str(&format!("{c} v{n}={{0}};\n"));
            frame.locals.push(t);
        }
    }

    fn ctype(&mut self, t: Concrete) -> String {
        let size = self.types.layout(t).unwrap().size();
        match size {
            0 | 1 => String::from("uint8_t"),
            2 | 4 | 8 => format!("uint{}_t", size * 8),
            16 => String::from("__uint128_t"),
            _ => {
                intern(&mut self.sizes, size);
                format!("B{size}")
            }
        }
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let backend = args.next().unwrap_or_default();
    if backend == "wrappers" {
        exports::wrappers(
            args.next().unwrap(),
            args.next().unwrap() == "1",
            args.collect(),
        );
        return;
    }
    let exports: Vec<String> = args.collect();
    let library = !exports.is_empty();
    assert!(if library {
        backend == "llvm" || backend == "direct"
    } else {
        backend.is_empty() || backend == "direct"
    });
    let bytes = fs::read("program.mir").unwrap();
    let Ok(((config, entry), (units, _))) = encoding::from_bytes::<Verdict>(&bytes) else {
        panic!("cannot decode checked verdict");
    };
    let mut functions = HashMap::new();
    let mut data = HashMap::new();
    let mut items = ItemMap::new(config);
    for (bodies, declarations) in units.into_vec() {
        for (id, item) in bodies.into_vec() {
            functions.insert(id, item);
        }
        for (id, (_, packed)) in declarations.into_vec() {
            let key = match packed.get() {
                Declaration::Static(s) => s.id,
                d => {
                    items.insert(id, &d);
                    continue;
                }
            };
            data.insert(key, packed);
        }
    }
    let mut m = Module {
        types: Types::new(&items),
        functions: if library {
            exports::roots(&functions, &exports)
        } else {
            vec![(entry, Vec::new())]
        },
        data: Vec::new(),
        tables: Vec::new(),
        opened_at: None,
        slots: Vec::new(),
        sizes: Vec::new(),
        inputs: false,
        threads: false,
        storage: Vec::new(),
        declarations: String::new(),
        code: String::new(),
        init: String::new(),
    };
    if backend == "direct" {
        if library {
            direct::emit(&mut m, &functions, &exports);
        } else {
            let start = functions.get(&entry).unwrap().1.get();
            assert!(
                start.parameters.len() == 0 && matches!(start.result, Ty::Int(mir::IntTy::U8)),
                "unsupported direct Wasm program entry; expected fn() -> u8"
            );
            direct::emit(&mut m, &functions, &[String::from("_start")]);
        }
        return;
    }
    // Calls append new monomorphizations to this queue. A function can
    // refer back to its own index even before its body is complete.
    let mut i = 0;
    let mut rows = 0;
    let mut cols = 0;
    while i < m.functions.len() {
        while i < m.functions.len() {
            let (_, packed) = functions.get(&m.functions[i].0).unwrap();
            m.emit(i, packed, exports.get(i));
            i += 1;
        }
        m.wire(rows, cols);
        rows = m.tables.len();
        cols = m.slots.len();
        // A later callee may construct another implementation of a trait
        // already opened by a caller. Re-emit the bodies against the enlarged
        // table set, retaining the function indices and wired slots.
        if let Some(seen) = m.opened_at {
            if seen < rows {
                m.code.clear();
                m.declarations.clear();
                m.opened_at = None;
                i = 0;
            }
        }
        // A static initializer can point to a function that no call names.
        // Scan each one once, including statics reached by those functions.
        while i == m.functions.len() && m.storage.len() < m.data.len() {
            let index = m.storage.len();
            let id = m.data[index];
            m.global(index, data.get(&id));
        }
    }
    eprintln!("Lowered {i} Rattle function instances");
    let mut out = String::from("#include \"runtime.h\"\n");
    for size in m.sizes {
        out.push_str(&format!(
            "typedef struct {{ uint8_t bytes[{size}]; }} B{size};\n"
        ));
    }
    if m.inputs {
        out.push_str("#ifdef RATTLE_STANDALONE\nuint64_t rattle_inputs[6];\n");
        out.push_str("__attribute__((export_name(\"rattle_map\"))) uint64_t rattle_map(uint64_t bytes) { return map_pages(bytes); }\n");
        out.push_str("#else\n#error argv and environment require the standalone host\n#endif\n");
    }
    if !m.tables.is_empty() {
        out.push_str(&format!(
            "static uint64_t witnesses[{}][{}];\n",
            rows,
            cols.max(1)
        ));
    }
    // A function reached via a constant may itself spawn a thread.
    let mut locals = String::new();
    for (index, (align, size, local)) in m.storage.into_iter().enumerate() {
        if m.threads && local {
            locals.push_str(&format!("_Alignas({align}) uint8_t g{index}[{size}];\n"));
        } else {
            m.declarations.push_str(&format!(
                "_Alignas({align}) static uint8_t g{index}[{size}];\n"
            ));
        }
    }
    if m.threads {
        out.push_str("struct thread_locals {\n");
        out.push_str(&locals);
        out.push_str("};\n#include \"threads.h\"\n");
    } else {
        out.push_str("#define TLS(name) name\n#define TICK() ((void)0)\n");
        out.push_str("#define rattle_wait wait_single_thread\n#define rattle_wake(p,n) 0\n");
    }
    out.push_str(&m.declarations);
    out.push_str(&m.code);
    if library {
        assert!(
            !m.inputs
                && !m.threads
                && m.data.is_empty()
                && m.tables.is_empty()
                && m.init.is_empty(),
            "Wasm libraries do not support host inputs, threads, statics or dispatch tables"
        );
    } else {
        out.push_str("int rattle_main(void) {\n");
        out.push_str(&m.init);
        out.push_str("return f0();\n}\n");
    }
    fs::write("program.c", out.as_bytes()).unwrap();
}

fn literal(n: u128) -> String {
    let low = n as u64;
    if n == low as u128 {
        return format!("{low}ULL");
    }
    format!("(((__uint128_t){}ULL<<64)|{low}ULL)", (n >> 64) as u64)
}

fn operand(op: Operand) -> String {
    match op {
        Operand::Copy(n) => format!("v{n}"),
        Operand::Constant(_, n) => literal(n as u128),
        Operand::WideConstant(_, n) => literal(n),
    }
}

impl Module<'_> {
    // MIR uses zero bits for uninitialized storage. A MaybeUninit can
    // occupy an entire aggregate, including fields of a suspended future.
    fn value(&mut self, f: &Frame, op: Operand) -> String {
        if let Operand::Constant(Ty::Term(index), 0) = op {
            let t = f.env.lookup(index).unwrap();
            if matches!(self.types.view(t), View::MaybeUninit(_)) {
                return format!("({}){{0}}", self.ctype(t));
            }
        }
        operand(op)
    }

    fn arguments(&mut self, f: &Frame, args: mir::List<'_, Operand>) -> String {
        let mut result = String::new();
        for op in args {
            if !result.is_empty() {
                result.push_str(", ");
            }
            result.push_str(&self.value(f, op));
        }
        result
    }

    fn body(&mut self, f: &mut Frame, body: Body<'_>) {
        for statement in body {
            let id = f.serial;
            f.serial += 1;
            let line = match statement {
                Statement::Vector(n, op) => {
                    let value = self.vector(f, f.locals[n as usize], op);
                    format!("v{n} = {value};")
                }
                Statement::Assign(n, r) => {
                    let target = f.locals[n as usize];
                    let value = self.rvalue(f, target, r);
                    format!("v{n} = {value};")
                }
                Statement::Store(dest, src) => {
                    let (p, t) = self.place(f, dest);
                    let value = self.value(f, src);
                    self.store(&p, 0, t, &value)
                }
                Statement::Call(n, FunctionRef::Indirect(pointer), args) => {
                    self.indirect(f, n, operand(pointer), args)
                }
                Statement::Call(n, FunctionRef::Method(witness, id, index, params), args)
                    if !matches!(witness, GenericArg::Known(_)) =>
                {
                    let pointer = self.method_slot(f, witness, id, index, params);
                    self.indirect(f, n, pointer, args)
                }
                Statement::Call(n, callee, args) => {
                    let index = self.function(f, callee);
                    format!("v{n} = f{index}({});", self.arguments(f, args))
                }
                Statement::Cond(test, a, b) => {
                    self.code.push_str(&format!("if ({}) {{\n", operand(test)));
                    self.body(f, a);
                    self.code.push_str("} else {\n");
                    self.body(f, b);
                    String::from("}")
                }
                Statement::Switch(test, arms, default) => {
                    self.code
                        .push_str(&format!("switch ({}) {{\n", operand(test)));
                    for arm in arms {
                        for key in arm.keys {
                            self.code.push_str(&format!("case {}:\n", literal(key)));
                        }
                        self.body(f, arm.body);
                        self.code.push_str("break;\n");
                    }
                    self.code.push_str("default: ;\n");
                    self.body(f, default);
                    String::from("}")
                }
                Statement::WithWitness(table, id, terms, locals, body) => {
                    self.open_witness(f, table, id, terms, locals, body);
                    String::from("__builtin_trap();")
                }
                Statement::WithStorage(n, ty, b) => {
                    let layout = self.types.layout(f.resolve(ty)).unwrap();
                    let (align, size) = (layout.align(), layout.size().max(1));
                    self.code.push_str(&format!(
                        "{{ _Alignas({align}) uint8_t s{id}[{size}]={{0}}; v{n} = PTR(s{id});\n"
                    ));
                    self.body(f, b);
                    String::from("}")
                }
                Statement::Block(b) => {
                    f.labels.push(id);
                    self.body(f, b);
                    f.labels.pop();
                    format!("L{id}: ;")
                }
                Statement::Loop(b) => {
                    self.code.push_str(&format!("L{id}: TICK();\n"));
                    f.labels.push(id);
                    self.body(f, b);
                    f.labels.pop();
                    format!("goto L{id};")
                }
                Statement::Label(label) => format!("resume_{label}: ;"),
                Statement::Exit(depth) => {
                    format!("goto L{};", f.labels[f.labels.len() - 1 - depth as usize])
                }
                Statement::Return(op) => format!("return {};", self.value(f, op)),
                Statement::Abort(kind) => {
                    let number = match kind {
                        mir::AbortKind::UserAbort => 0,
                        mir::AbortKind::StackOverflow => 1,
                        mir::AbortKind::HeapOverflow => 2,
                        mir::AbortKind::TypeOverflow => 3,
                        mir::AbortKind::TableOverflow => 4,
                    };
                    format!("rattle_abort({number});")
                }
                Statement::Unreachable => String::from("__builtin_trap();"),
                Statement::Bulk(n, op, mut args) => {
                    let a = operand(args.next().unwrap());
                    let b = operand(args.next().unwrap());
                    let size = operand(args.next().unwrap());
                    match op {
                        mir::BulkOp::CopyBytes | mir::BulkOp::CopyNonoverlapping => {
                            format!("if ({size}) memmove(P({a}),P({b}),{size}); v{n}=0;")
                        }
                        mir::BulkOp::FillBytes => {
                            format!("if ({size}) memset(P({a}),{b},{size}); v{n}=0;")
                        }
                        mir::BulkOp::CompareBytes => {
                            format!("v{n} = {size} ? memcmp(P({a}),P({b}),{size}) : 0;")
                        }
                    }
                }
                other => panic!("unsupported statement {other:?}"),
            };
            self.code.push_str(&line);
            self.code.push_str("\n");
        }
    }
}
