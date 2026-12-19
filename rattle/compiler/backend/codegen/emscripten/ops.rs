use crate::*;
use mir::{BinaryOp as B, Format::Binary64, Intrinsic as I, Mode, UnaryOp as U, WideOp};

fn double(v: View) -> bool {
    matches!(
        v,
        View::Scalar(Ty::Float(Binary64) | Ty::MaybeNan(Binary64))
    )
}

impl Module<'_> {
    pub fn number(&mut self, t: Concrete) -> String {
        match self.types.view(t) {
            View::Scalar(Ty::Int(mir::IntTy::I128)) => String::from("__int128_t"),
            View::Scalar(Ty::Int(i)) if i.is_signed() => format!("int{}_t", i.width()),
            View::Scalar(Ty::Isize) => String::from("int64_t"),
            View::Scalar(Ty::Float(fmt) | Ty::MaybeNan(fmt)) => {
                panic!("unsupported floating point {fmt:?}")
            }
            _ => self.ctype(t),
        }
    }

    pub fn unary(&mut self, t: Concrete, op: U, x: String) -> String {
        let bits = self.types.layout(t).unwrap().size() * 8;
        if double(self.types.view(t)) {
            return match op {
                U::Neg => format!("BITS(-F64({x}))"),
                U::Abs(_) => format!("BITS(__builtin_fabs(F64({x})))"),
                U::Sqrt(_) => format!("BITS(__builtin_sqrt(F64({x})))"),
                U::ToWhole(_, mir::Rounding::TowardNegative) => {
                    format!("BITS(__builtin_floor(F64({x})))")
                }
                U::ToWhole(_, mir::Rounding::TiesAway) => {
                    format!("BITS(__builtin_round(F64({x})))")
                }
                U::ToWhole(_, mir::Rounding::TowardZero) => {
                    format!("BITS(__builtin_trunc(F64({x})))")
                }
                U::ToWhole(_, mir::Rounding::TowardPositive) => {
                    format!("BITS(__builtin_ceil(F64({x})))")
                }
                U::ToWhole(_, mir::Rounding::TiesEven) => {
                    format!("BITS(__builtin_nearbyint(F64({x})))")
                }
                U::IsNan => format!("__builtin_isnan(F64({x}))"),
                _ => panic!("unsupported floating point operator {op:?}"),
            };
        }
        match op {
            U::Abs(Mode::Wrapping) => {
                let c = self.number(t);
                format!("((({c}){x})<0 ? 0ULL-{x} : {x})")
            }
            U::Not if matches!(self.types.view(t), View::Scalar(Ty::Bool)) => format!("!{x}"),
            U::Not => format!("({})(~{x})", self.ctype(t)),
            U::Neg => format!("(0ULL-{x})"),
            U::SwapBytes => format!("__builtin_bswap{bits}({x})"),
            U::CountOnes if bits <= 64 => format!("__builtin_popcountll((uint{bits}_t){x})"),
            U::LeadingZeros if bits <= 64 => {
                format!("({x} ? __builtin_clzll({x}) - (64 - {bits}) : {bits})")
            }
            U::TrailingZeros if bits <= 64 => format!("({x} ? __builtin_ctzll({x}) : {bits})"),
            _ => panic!("unsupported unary operator {op:?}"),
        }
    }

    pub fn binary(&mut self, t: Concrete, op: B, x: String, y: String) -> String {
        if let View::Scalar(Ty::Float(fmt) | Ty::MaybeNan(fmt)) = self.types.view(t) {
            let (read, bits) = match fmt {
                Binary64 => ("F64", "BITS"),
                mir::Format::Binary32 => ("F32", "BITS32"),
            };
            let a = format!("{read}({x})");
            let b = format!("{read}({y})");
            return match op {
                B::Add(_) => format!("{bits}({a}+{b})"),
                B::Sub(_) => format!("{bits}({a}-{b})"),
                B::Mul(_) => format!("{bits}({a}*{b})"),
                B::Div(_) => format!("{bits}({a}/{b})"),
                // Rattle keeps the first operand on ties, including signed zeros.
                B::Min(_) => format!("(__builtin_isnan({a}) || {b} < {a} ? {y} : {x})"),
                B::Max(_) => format!("(__builtin_isnan({a}) || {a} < {b} ? {y} : {x})"),
                B::Eq => format!("({a}=={b})"),
                B::Ne => format!("({a}!={b})"),
                B::Lt => format!("({a}<{b})"),
                B::Le => format!("({a}<={b})"),
                B::Gt => format!("({a}>{b})"),
                B::Ge => format!("({a}>={b})"),
                _ => panic!("unsupported floating point operator {op:?}"),
            };
        }
        let ty = self.number(t);
        let a = format!("(({ty}){x})");
        let b = format!("(({ty}){y})");
        let bits = self.types.layout(t).unwrap().size() * 8;
        match op {
            B::Add(Mode::Saturating) | B::Sub(Mode::Saturating) | B::Mul(Mode::Saturating) => {
                assert!(ty.starts_with("u"));
                let (name, bound) = match op {
                    B::Add(_) => ("add", "-1"),
                    B::Sub(_) => ("sub", "0"),
                    _ => ("mul", "-1"),
                };
                format!(
                    "({{ {ty} z; __builtin_{name}_overflow({a},{b},&z) ? ({ty}){bound} : z; }})"
                )
            }
            B::Add(_) => format!("(0ULL+{x}+{y})"),
            B::Sub(_) => format!("(0ULL+{x}-{y})"),
            B::Mul(_) => format!("(1ULL*{x}*{y})"),
            B::Div(Mode::Strict) => format!("({a}/{b})"),
            B::Rem(Mode::Strict) => format!("({a}%{b})"),
            B::Min(_) => format!("({a}<{b}?{a}:{b})"),
            B::Max(_) => format!("({a}>{b}?{a}:{b})"),
            B::BitAnd => format!("({x}&{y})"),
            B::BitOr => format!("({x}|{y})"),
            B::BitXor => format!("({x}^{y})"),
            B::Shl(_) => format!("((0ULL+{x})<<({y}%{bits}))"),
            B::Shr(_) => format!("({a}>>({y}%{bits}))"),
            B::Eq => format!("({a}=={b})"),
            B::Ne => format!("({a}!={b})"),
            B::Lt => format!("({a}<{b})"),
            B::Le => format!("({a}<={b})"),
            B::Gt => format!("({a}>{b})"),
            B::Ge => format!("({a}>={b})"),
            _ => panic!("unsupported binary operator {op:?}"),
        }
    }

    pub fn intrinsic(
        &mut self,
        f: &Frame,
        target: Concrete,
        op: I<'_>,
        mut args: mir::List<'_, Operand>,
    ) -> String {
        if let I::SystemCall(call) = &op {
            let name = std::str::from_utf8(call.name()).unwrap();
            for byte in name.bytes() {
                assert!(byte.is_ascii_alphanumeric() || byte == b'_');
            }
            return format!("sys_{name}({})", self.arguments(f, args));
        }
        if matches!(op, I::SpinLoop | I::Fence) {
            return String::from("0");
        }
        let first = args.next().unwrap();
        let x = self.value(f, first);
        match op {
            I::Transmute(_, _) | I::Addr | I::BlackBox(_) => x,
            I::Select(_) => format!(
                "({x}?{}:{})",
                self.value(f, args.next().unwrap()),
                self.value(f, args.next().unwrap())
            ),
            I::Wide(WideOp::WideningMul, _) => {
                let y = operand(args.next().unwrap());
                let ty = self.number(f.ty(first));
                let bits = self.types.layout(f.ty(first)).unwrap().size() * 8;
                assert!(bits <= 64);
                let (lo, low) = self.field(target, 0, 0);
                let (hi, high) = self.field(target, 0, 1);
                let a = self.ctype(low);
                let b = self.ctype(high);
                let pair = self.ctype(target);
                let mut product = format!("(__uint128_t)({ty}){x} * ({ty}){y}");
                for addend in args {
                    product.push_str(&format!(" + ({ty}){}", operand(addend)));
                }
                format!(
                    "({{ {pair} pair={{0}}; __uint128_t n={product}; PUT({a},&pair,{lo},n); PUT({b},&pair,{hi},n>>{bits}); pair; }})"
                )
            }
            I::Wide(op, _) => {
                let operation = match op {
                    WideOp::OverflowingMul => "mul",
                    WideOp::OverflowingAdd => "add",
                    WideOp::OverflowingSub => "sub",
                    _ => panic!("unsupported wide arithmetic {op:?}"),
                };
                let y = operand(args.next().unwrap());
                let (offset, t) = self.field(target, 0, 0);
                let (flag, _) = self.field(target, 0, 1);
                let c = self.number(t);
                let pair = self.ctype(target);
                format!(
                    "({{ {pair} pair={{0}}; {c} n; int ov=__builtin_{operation}_overflow(({c}){x},({c}){y},&n); PUT({c},&pair,{offset},n); PUT(uint8_t,&pair,{flag},ov); pair; }})"
                )
            }
            I::WithAddr => operand(args.next().unwrap()),
            I::MapPages => format!("map_pages({x})"),
            I::UnmapPages => format!("unmap_pages({x},{})", self.arguments(f, args)),
            I::RemapPages => format!("remap_pages({x},{})", self.arguments(f, args)),
            I::Repeat(_) => {
                let View::Array(t, count) = self.types.view(target) else {
                    panic!("expected array");
                };
                let a = self.ctype(target);
                let elem = self.ctype(t);
                if self.types.layout(t).unwrap().size() == 0 {
                    return String::from("0");
                }
                format!(
                    "({{ {a} r={{0}}; for(size_t i=0;i<{count};i++) PUT({elem},&r,i*sizeof({elem}),{x}); r; }})"
                )
            }
            // Each instance owns its memory. No suspension can occur within an atomic operation.
            I::AtomicLoad(_, ty) => format!("GET({},{x},0)", self.ctype(f.resolve(ty))),
            I::AtomicStore(_, ty) => format!(
                "({{ PUT({},{x},0,{}); 0; }})",
                self.ctype(f.resolve(ty)),
                self.arguments(f, args)
            ),
            I::Swap(_, ty)
            | I::CompareExchange(_, ty)
            | I::Fetch(B::Add(Mode::Wrapping), _, ty) => {
                let c = self.ctype(f.resolve(ty));
                let y = operand(args.next().unwrap());
                let update = match op {
                    I::Swap(..) => y,
                    I::CompareExchange(..) => format!("old=={y}?{}:old", self.arguments(f, args)),
                    _ => format!("old+{y}"),
                };
                format!("({{ {c} old=GET({c},{x},0); PUT({c},{x},0,{update}); old; }})")
            }
            I::Spawn => {
                self.threads = true;
                format!("rattle_spawn({x},{})", self.arguments(f, args))
            }
            I::Wake => {
                let count = match args.next() {
                    Some(n) => operand(n),
                    None => String::from("UINT32_MAX"),
                };
                format!("rattle_wake({x},{count})")
            }
            I::Wait => {
                let expected = operand(args.next().unwrap());
                let timeout = match args.next() {
                    Some(n) => operand(n),
                    None => String::from("UINT64_MAX"),
                };
                format!("rattle_wait({x},{expected},{timeout})")
            }
            _ => panic!("unsupported intrinsic {op:?}"),
        }
    }
}
