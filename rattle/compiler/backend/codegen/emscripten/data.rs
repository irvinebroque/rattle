use crate::*;
use mir::Constant;

impl Module<'_> {
    pub fn global(&mut self, index: usize, packed: Option<&PackedDeclaration>) {
        let (terms, ty, value) = if let Some(item) = packed {
            let Declaration::Static(s) = item.get() else {
                panic!("expected static");
            };
            (s.terms, s.ty, Some(s.initial))
        } else {
            let id = self.data[index];
            let Some(Declaration::ThreadLocal(t)) = self.types.declaration(id) else {
                panic!("no declaration for {id:?}");
            };
            (t.terms, t.ty, None)
        };
        let env = self
            .types
            .instantiate(
                &Generics {
                    parameter_count: 0,
                    terms,
                },
                &[],
            )
            .unwrap();
        let t = env.resolve(ty).unwrap();
        let layout = self.types.layout(t).unwrap();
        self.storage
            .push((layout.align(), layout.size().max(1), value.is_none()));
        if let Some(c) = value {
            self.constant(&env, t, c, format!("g{index}"));
        }
    }

    fn constant(&mut self, env: &Environment, t: Concrete, c: Constant<'_>, p: String) {
        match c {
            Constant::Function(id, terms) => {
                let mut args = Vec::new();
                for term in terms {
                    args.push(env.lookup(term).unwrap());
                }
                let index = intern(&mut self.functions, (id, args));
                self.init
                    .push_str(&format!("PUT(uint64_t,{p},0,PTR(&f{index}));"));
            }
            Constant::Scalar(_, n) => {
                let s = self.store(&p, 0, t, &literal(n));
                self.init.push_str(&s);
            }
            Constant::Static(id, offset) => {
                let i = intern(&mut self.data, id);
                self.init
                    .push_str(&format!("PUT(uint64_t,{p},0,PTR(g{i})+{offset});"));
            }
            Constant::Aggregate(_, variant, fields) => {
                let tag = self.tag(&p, t, variant);
                self.init.push_str(&tag);
                if let Some(bytes) = fields.as_bytes() {
                    if !bytes.is_empty() {
                        self.init.push_str(&format!("memcpy({p},(uint8_t[]){{"));
                        for byte in bytes {
                            self.init.push_str(&format!("{byte},"));
                        }
                        self.init.push_str(&format!("}},{});", bytes.len()));
                    }
                } else {
                    for (i, field) in fields.enumerate() {
                        let (offset, ty) = self.field(t, variant, i as u64);
                        self.constant(env, ty, field, format!("{p}+{offset}"));
                    }
                }
            }
            Constant::Repeat(_, count, element) => {
                for i in 0..count {
                    let (offset, ty) = self.field(t, 0, i);
                    self.constant(env, ty, element.get(), format!("{p}+{offset}"));
                }
            }
            other => panic!("unsupported constant {other:?}"),
        }
        self.init.push_str("\n");
    }
}
