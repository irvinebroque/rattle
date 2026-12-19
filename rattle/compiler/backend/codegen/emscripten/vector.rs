use crate::*;
use mir::VectorOp;

// Lower the integer lane operations used by the standard library's slice
// search. Clang can vectorize the loops without changing Rattle's layout.
impl Module<'_> {
    fn lane(&mut self, f: &Frame, op: Operand) -> String {
        let x = operand(op);
        if let View::Simd(t, _) = self.types.view(f.ty(op)) {
            let c = self.ctype(t);
            return format!("GET({c},&{x},i*sizeof({c}))");
        }
        x
    }

    pub fn vector(&mut self, f: &Frame, target: Concrete, op: VectorOp<'_>) -> String {
        let mask = if matches!(op, VectorOp::AllOnesIf(_)) {
            "-"
        } else {
            ""
        };
        match op {
            VectorOp::FromArray(x) | VectorOp::ToArray(x) | VectorOp::Reinterpret(x) => operand(x),
            VectorOp::Select(mask, x, y) => {
                let View::Simd(t, count) = self.types.view(target) else {
                    panic!("expected SIMD");
                };
                let condition = match mask {
                    mir::Mask::TrueLanes(m) => self.lane(f, m),
                    mir::Mask::TopBits(m) => {
                        let View::Simd(lane, _) = self.types.view(f.ty(m)) else {
                            panic!("expected SIMD mask");
                        };
                        let bit = self.types.layout(lane).unwrap().size() * 8 - 1;
                        format!("({} >> {bit})", self.lane(f, m))
                    }
                    mir::Mask::FirstLanes(n) => format!("i < {}", operand(n)),
                    mir::Mask::SetBits(m) => format!("(({} >> i) & 1)", operand(m)),
                };
                let v = self.ctype(target);
                let elem = self.ctype(t);
                let a = self.lane(f, x);
                let b = self.lane(f, y);
                format!(
                    "({{ {v} r={{0}}; for(size_t i=0;i<{count};i++) PUT({elem},&r,i*sizeof({elem}),({condition}) ? {a} : {b}); r; }})"
                )
            }
            VectorOp::ToBitmask(x) => {
                let View::Simd(t, count) = self.types.view(f.ty(x)) else {
                    panic!("expected SIMD");
                };
                let top = if matches!(self.types.view(t), View::Scalar(Ty::Bool)) {
                    0
                } else {
                    self.types.layout(t).unwrap().size() * 8 - 1
                };
                let lane = self.lane(f, x);
                format!(
                    "({{ uint64_t m=0; for(size_t i=0;i<{count};i++) m|=(uint64_t)({lane}>>{top})<<i; m; }})"
                )
            }
            VectorOp::EachLane(r) | VectorOp::AllOnesIf(r) => {
                let View::Simd(t, count) = self.types.view(target) else {
                    panic!("expected SIMD");
                };
                let v = self.ctype(target);
                let elem = self.ctype(t);
                let value = match r {
                    Rvalue::Operand(x) => self.lane(f, x),
                    Rvalue::Binary(b, ty, x, y) => {
                        let a = self.lane(f, x);
                        let c = self.lane(f, y);
                        self.binary(f.resolve(ty), b, a, c)
                    }
                    other => panic!("unsupported SIMD expression {other:?}"),
                };
                format!(
                    "({{ {v} r={{0}}; for(size_t i=0;i<{count};i++) PUT({elem},&r,i*sizeof({elem}),{mask}({value})); r; }})"
                )
            }
            other => panic!("unsupported vector operation {other:?}"),
        }
    }
}
