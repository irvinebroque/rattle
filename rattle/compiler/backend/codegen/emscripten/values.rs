use crate::*;

impl Module<'_> {
    pub fn store(&mut self, p: &str, offset: u64, t: Concrete, value: &str) -> String {
        if self.types.layout(t).unwrap().size() == 0 {
            return String::new();
        }
        format!("PUT({},{p},{offset},{value});", self.ctype(t))
    }

    fn load(&mut self, p: &str, offset: u64, t: Concrete) -> String {
        if self.types.layout(t).unwrap().size() == 0 {
            return String::from("0");
        }
        format!("GET({},{p},{offset})", self.ctype(t))
    }

    pub fn field(&mut self, t: Concrete, v: u32, index: u64) -> (u64, Concrete) {
        self.types.layout(t).unwrap();
        self.types.kept_shape(t).field(v, index).unwrap()
    }

    pub fn place(&mut self, f: &Frame, place: Place<'_>) -> (String, Concrete) {
        let mut address = operand(place.pointer);
        let mut t = f.resolve(place.ty);
        for projection in place.projections {
            match projection {
                Projection::Field(v, i) => {
                    let (offset, field) = self.field(t, v, i as u64);
                    address.push_str(&format!("+{offset}"));
                    t = field;
                }
                Projection::Element(index) | Projection::Further(index) => {
                    if matches!(projection, Projection::Element(_)) {
                        let View::Array(item, _) = self.types.view(t) else {
                            panic!("expected array");
                        };
                        t = item;
                    }
                    let size = self.types.layout(t).unwrap().size();
                    address.push_str(&format!("+{}*{size}ULL", operand(index)));
                }
                Projection::Unaligned => {}
            }
        }
        (address, t)
    }

    pub fn tag(&mut self, p: &str, t: Concrete, v: u32) -> String {
        self.types.layout(t).unwrap();
        let shape = self.types.kept_shape(t);
        let tag = shape.tag();
        if tag.size() != 0 {
            if let Some(bits) = shape.tag_of_variant(v) {
                return format!(
                    "PUT(uint{}_t,{p},{},{}ULL);",
                    tag.size() * 8,
                    tag.offset(),
                    bits
                );
            }
        }
        String::new()
    }

    fn variant(&mut self, p: &str, t: Concrete) -> String {
        self.types.layout(t).unwrap();
        let shape = self.types.kept_shape(t);
        let tag = shape.tag();
        if tag.size() == 0 {
            return format!("{}", shape.untagged().unwrap_or(0));
        }
        let mut s = format!(
            "({{ uint64_t tag=GET(uint{}_t,{p},{}); ",
            tag.size() * 8,
            tag.offset()
        );
        for i in 0..shape.variant_count() {
            if let Some(bits) = shape.tag_of_variant(i) {
                s.push_str(&format!("tag=={bits}ULL ? {i} : "));
            }
        }
        s.push_str(&format!("{}; }})", shape.untagged().unwrap_or(0)));
        s
    }

    pub fn rvalue(&mut self, f: &Frame, target: Concrete, r: Rvalue<'_>) -> String {
        match r {
            Rvalue::Operand(op) => self.value(f, op),
            Rvalue::AddressOf(place) => self.place(f, place).0,
            Rvalue::Load(place) => {
                let (address, t) = self.place(f, place);
                self.load(&address, 0, t)
            }
            Rvalue::Extract(op, v, i) => {
                let (offset, t) = self.field(f.ty(op), v, i as u64);
                self.load(&format!("&{}", operand(op)), offset, t)
            }
            Rvalue::Construct(ty, v, fields) => {
                let t = f.resolve(ty);
                let mut s = format!("({{ {} a={{0}}; ", self.ctype(t));
                s.push_str(&self.tag("&a", t, v));
                for (i, op) in fields.enumerate() {
                    let (offset, field) = self.field(t, v, i as u64);
                    let value = self.value(f, op);
                    s.push_str(&self.store("&a", offset, field, &value));
                }
                s.push_str(" a; })");
                s
            }
            Rvalue::VariantOf(op) => self.variant(&format!("&{}", operand(op)), f.ty(op)),
            Rvalue::VariantAt(place) => {
                let (address, t) = self.place(f, place);
                self.variant(&address, t)
            }
            Rvalue::ConstValue(i) => {
                let View::Const(n) = self.types.view(f.env.lookup(i).unwrap()) else {
                    panic!("expected a constant")
                };
                literal(n as u128)
            }
            Rvalue::SizeOf(ty) => format!("{}", self.types.layout(f.resolve(ty)).unwrap().size()),
            Rvalue::AlignOf(ty) => format!("{}", self.types.layout(f.resolve(ty)).unwrap().align()),
            Rvalue::StaticPointer(id) if id == ItemId::input_bounds() => {
                self.inputs = true;
                String::from("PTR(rattle_inputs)")
            }
            Rvalue::StaticPointer(id) => format!("PTR(g{})", intern(&mut self.data, id)),
            Rvalue::ThreadLocalPointer(id) => format!("PTR(TLS(g{}))", intern(&mut self.data, id)),
            Rvalue::SizeFrom(GenericArg::TablePart(ptr, index)) => {
                self.slot(ptr, Slot::Size(index))
            }
            Rvalue::AlignFrom(GenericArg::TablePart(ptr, index)) => {
                self.slot(ptr, Slot::Align(index))
            }
            Rvalue::IsSame(GenericArg::FromTable(a), GenericArg::FromTable(b)) => {
                format!("({} == {})", operand(a), operand(b))
            }
            Rvalue::TablePointer(term) => {
                let table = intern(&mut self.tables, f.env.lookup(term).unwrap());
                format!("PTR(&witnesses[{table}])")
            }
            Rvalue::BitCast(from, to, x) => {
                let size = self.types.layout(f.resolve(from)).unwrap().size();
                assert_eq!(size, self.types.layout(f.resolve(to)).unwrap().size());
                operand(x)
            }
            Rvalue::FunctionPointer(call) => format!("PTR(&f{})", self.function(f, call)),
            Rvalue::Intrinsic(op, args) => self.intrinsic(f, target, op, args),
            Rvalue::ChooseBits(_, x) => operand(x),
            Rvalue::RoundingCast(
                _,
                from,
                Ty::Float(mir::Format::Binary64) | Ty::MaybeNan(mir::Format::Binary64),
                op,
            ) => {
                let t = f.resolve(from);
                match self.types.view(t) {
                    View::Scalar(
                        Ty::Float(mir::Format::Binary64) | Ty::MaybeNan(mir::Format::Binary64),
                    ) => operand(op),
                    // Float locals carry their IEEE bits. Decode before widening.
                    View::Scalar(
                        Ty::Float(mir::Format::Binary32) | Ty::MaybeNan(mir::Format::Binary32),
                    ) => format!("BITS(__builtin_bit_cast(float, (uint32_t){}))", operand(op)),
                    _ => format!("BITS(({}){})", self.number(t), operand(op)),
                }
            }
            Rvalue::SaturatingCast(Ty::Float(mir::Format::Binary64), Ty::Int(to), x) => {
                let v = format!("F64({})", operand(x));
                let width = to.width();
                assert!(width <= 64);
                // C only defines a floating-to-integer conversion inside range.
                // Test NaNs and the two bounds before performing the cast.
                if to.is_signed() {
                    format!(
                        "(__builtin_isnan({v})?0:{v}<=INT{width}_MIN?INT{width}_MIN:{v}>=INT{width}_MAX?INT{width}_MAX:(int{width}_t){v})"
                    )
                } else {
                    format!("(!({v}>0)?0:{v}>=UINT{width}_MAX?UINT{width}_MAX:(uint{width}_t){v})")
                }
            }
            Rvalue::Cast(Ty::Float(mir::Format::Binary64), Ty::Int(to), op) => {
                let width = to.width();
                assert!(width <= 64);
                let bits = if to.is_signed() { width - 1 } else { width };
                let min = if to.is_signed() {
                    format!("-0x1p{bits}")
                } else {
                    String::from("0")
                };
                let c = self.number(target);
                format!(
                    "(({c})exact_integer(F64({}),{min},0x1p{bits}))",
                    operand(op)
                )
            }
            Rvalue::Cast(ty, to, op) | Rvalue::TruncatingCast(ty, to, op) => {
                if matches!(ty, Ty::Float(_) | Ty::MaybeNan(_)) {
                    panic!("unsupported floating point cast from {ty:?} to {to:?}");
                }
                format!("(({}){})", self.number(f.resolve(ty)), operand(op))
            }
            Rvalue::Unary(op, ty, x) => self.unary(f.resolve(ty), op, operand(x)),
            Rvalue::Binary(op, ty, x, y) => self.binary(f.resolve(ty), op, operand(x), operand(y)),
            other => panic!("unsupported expression {other:?}"),
        }
    }
}
