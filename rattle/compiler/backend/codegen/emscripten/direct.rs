use crate::*;
use mir::{BinaryOp, IntTy, Mode};

const I32: u8 = 0x7f;
const I64: u8 = 0x7e;

fn unsigned(out: &mut Vec<u8>, mut value: usize) {
    while value >= 128 {
        out.push(value as u8 | 128);
        value >>= 7;
    }
    out.push(value as u8);
}

fn signed(out: &mut Vec<u8>, mut value: i64) {
    loop {
        let bits = value as u8 & 127;
        value >>= 7;
        if (value == 0 && bits < 64) || (value == -1 && bits >= 64) {
            out.push(bits);
            return;
        }
        out.push(bits | 128);
    }
}

fn sized(out: &mut Vec<u8>, bytes: &[u8]) {
    unsigned(out, bytes.len());
    out.extend_from_slice(bytes);
}

fn section(out: &mut Vec<u8>, id: u8, count: usize, contents: &[u8]) {
    let mut bytes = Vec::new();
    unsigned(&mut bytes, count);
    bytes.extend_from_slice(contents);
    out.push(id);
    sized(out, &bytes);
}

fn integer(module: &Module, ty: Concrete) -> (u8, bool) {
    match module.types.view(ty) {
        View::Scalar(Ty::Int(IntTy::U8 | IntTy::U32) | Ty::Bool) => (I32, false),
        View::Scalar(Ty::Int(IntTy::I32)) => (I32, true),
        View::Scalar(Ty::Int(IntTy::U64)) => (I64, false),
        View::Scalar(Ty::Int(IntTy::I64)) => (I64, true),
        _ => panic!("unsupported direct Wasm type; expected i32/u32/i64/u64, u8 or bool"),
    }
}

fn binary(op: BinaryOp, (width, signed): (u8, bool)) -> u8 {
    use mir::BinaryOp::*;
    let unsigned = if signed { 0 } else { 1 };
    let (narrow, wide) = match op {
        Eq => (0x46, 0x51),
        Ne => (0x47, 0x52),
        Lt => (0x48 + unsigned, 0x53 + unsigned),
        Gt => (0x4a + unsigned, 0x55 + unsigned),
        Le => (0x4c + unsigned, 0x57 + unsigned),
        Ge => (0x4e + unsigned, 0x59 + unsigned),
        Add(Mode::Strict | Mode::Wrapping) => (0x6a, 0x7c),
        Sub(Mode::Strict | Mode::Wrapping) => (0x6b, 0x7d),
        Mul(Mode::Strict | Mode::Wrapping) => (0x6c, 0x7e),
        Div(Mode::Strict) => (0x6d + unsigned, 0x7f + unsigned),
        Rem(Mode::Strict) => (0x6f + unsigned, 0x81 + unsigned),
        BitAnd => (0x71, 0x83),
        BitOr => (0x72, 0x84),
        BitXor => (0x73, 0x85),
        _ => panic!("unsupported direct Wasm operation {op:?}"),
    };
    if width == I32 {
        narrow
    } else {
        wide
    }
}

struct Code {
    frame: Frame,
    used: Vec<u32>,
    bytes: Vec<u8>,
}

impl Code {
    fn local(&mut self, opcode: u8, slot: u32) {
        self.bytes.push(opcode);
        unsigned(&mut self.bytes, intern(&mut self.used, slot));
    }

    fn operand(&mut self, module: &Module, value: Operand) {
        match value {
            Operand::Copy(slot) => self.local(0x20, slot),
            Operand::Constant(ty, bits) => {
                if integer(module, self.frame.resolve(ty)).0 == I32 {
                    self.bytes.push(0x41);
                    signed(&mut self.bytes, bits as i32 as i64);
                } else {
                    self.bytes.push(0x42);
                    signed(&mut self.bytes, bits as i64);
                }
            }
            _ => panic!("unsupported direct Wasm operand {value:?}"),
        }
    }

    fn body(&mut self, module: &mut Module, body: Body, depth: usize) {
        for statement in body {
            match statement {
                Statement::Assign(slot, value) => {
                    match value {
                        Rvalue::Operand(arg) => self.operand(module, arg),
                        Rvalue::Binary(op, ty, left, right) => {
                            self.operand(module, left);
                            self.operand(module, right);
                            self.bytes
                                .push(binary(op, integer(module, self.frame.resolve(ty))));
                            let result = self.frame.locals[slot as usize];
                            if matches!(module.types.view(result), View::Scalar(Ty::Int(IntTy::U8)))
                            {
                                self.bytes.push(0x41);
                                signed(&mut self.bytes, 255);
                                self.bytes.push(0x71);
                            }
                        }
                        other => panic!("unsupported direct Wasm expression {other:?}"),
                    }
                    self.local(0x21, slot);
                }
                Statement::Call(slot, callee, args) => {
                    for arg in args {
                        self.operand(module, arg);
                    }
                    self.bytes.push(0x10);
                    unsigned(&mut self.bytes, module.function(&self.frame, callee));
                    self.local(0x21, slot);
                }
                Statement::Cond(test, yes, no) => {
                    self.operand(module, test);
                    self.bytes.extend_from_slice(&[0x04, 0x40]);
                    self.body(module, yes, depth + 1);
                    self.bytes.push(0x05);
                    self.body(module, no, depth + 1);
                    self.bytes.push(0x0b);
                }
                Statement::Block(inner) => self.block(module, inner, depth, false),
                Statement::Loop(inner) => self.block(module, inner, depth, true),
                Statement::Exit(level) => {
                    let labels = &self.frame.labels;
                    let target = labels[labels.len() - 1 - level as usize];
                    self.bytes.push(0x0c);
                    unsigned(&mut self.bytes, depth - target - 1);
                }
                Statement::Return(arg) => {
                    self.operand(module, arg);
                    self.bytes.push(0x0f);
                }
                Statement::Abort(_) | Statement::Unreachable => self.bytes.push(0x00),
                other => panic!("unsupported direct Wasm statement {other:?}"),
            }
        }
    }

    fn block(&mut self, module: &mut Module, body: Body, depth: usize, repeat: bool) {
        self.bytes.push(if repeat { 0x03 } else { 0x02 });
        self.bytes.push(0x40);
        self.frame.labels.push(depth);
        self.body(module, body, depth + 1);
        self.frame.labels.pop();
        if repeat {
            self.bytes.extend_from_slice(&[0x0c, 0]);
        }
        self.bytes.push(0x0b);
    }
}

pub fn emit(module: &mut Module, functions: &Functions, exports: &[String]) {
    let mut types = Vec::new();
    let mut indices = Vec::new();
    let mut names = Vec::new();
    let mut bodies = Vec::new();
    let mut index = 0;
    while index < module.functions.len() {
        let (_, packed) = functions.get(&module.functions[index].0).unwrap();
        let function = packed.get();
        assert!(
            matches!(function.entry, Entry::Start),
            "unsupported direct Wasm entry"
        );
        let mut frame = module.frame(index, &function.generics);
        let params = function.parameters.len();
        let mut signature = vec![0x60];
        unsigned(&mut signature, params);
        for ty in function.parameters {
            let resolved = frame.resolve(ty);
            frame.locals.push(resolved);
            signature.push(integer(module, resolved).0);
        }
        signature.push(1);
        signature.push(integer(module, frame.resolve(function.result)).0);
        unsigned(&mut indices, intern(&mut types, signature));
        for ty in function.variables {
            frame.locals.push(frame.resolve(ty));
        }
        let mut code = Code {
            frame,
            used: (0..params as u32).collect(),
            bytes: Vec::new(),
        };
        code.body(module, function.body, 0);
        let mut body = Vec::new();
        unsigned(&mut body, code.used.len() - params);
        for &slot in &code.used[params..] {
            body.push(1);
            body.push(integer(module, code.frame.locals[slot as usize]).0);
        }
        body.extend_from_slice(&code.bytes);
        body.extend_from_slice(&[0x00, 0x0b]);
        sized(&mut bodies, &body);
        index += 1;
    }
    for (index, name) in exports.iter().enumerate() {
        sized(&mut names, name.as_bytes());
        names.push(0);
        unsigned(&mut names, index);
    }
    let mut wasm = b"\0asm\x01\0\0\0".to_vec();
    section(&mut wasm, 1, types.len(), &types.concat());
    section(&mut wasm, 3, index, &indices);
    section(&mut wasm, 7, exports.len(), &names);
    section(&mut wasm, 10, index, &bodies);
    fs::write("program.direct.wasm", &wasm).unwrap();
}
