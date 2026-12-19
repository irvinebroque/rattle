use crate::*;

// Only allocate slots that the reachable program actually queries. A slot is
// shared by all witnesses of the same trait, including calls via supertraits.
#[derive(PartialEq)]
pub enum Slot {
    Method(Option<u32>, ItemId, u32, Vec<Concrete>),
    Size(u32),
    Align(u32),
}

impl Module<'_> {
    pub fn slot(&mut self, pointer: Operand, query: Slot) -> String {
        let i = intern(&mut self.slots, query);
        format!("GET(uint64_t,{},{}UL)", operand(pointer), 8 * i)
    }

    pub fn method_slot(
        &mut self,
        f: &Frame,
        witness: GenericArg,
        id: ItemId,
        index: u32,
        args: mir::List<'_, GenericArg>,
    ) -> String {
        let (pointer, part) = match witness {
            GenericArg::FromTable(p) => (p, None),
            GenericArg::TablePart(p, i) => (p, Some(i)),
            _ => panic!("expected dynamic witness"),
        };
        let mut params = Vec::new();
        for arg in args {
            params.push(f.argument(arg));
        }
        self.slot(pointer, Slot::Method(part, id, index, params))
    }

    // Methods can in turn introduce new methods and new tables. Fill each
    // table/slot pair once, leaving unrelated trait slots empty.
    pub fn wire(&mut self, rows: usize, cols: usize) {
        for row in 0..self.tables.len() {
            let witness = self.tables[row];
            for col in (if row < rows { cols } else { 0 })..self.slots.len() {
                let value = match &self.slots[col] {
                    Slot::Method(part, trait_id, index, extra) => {
                        let target = if let Some(i) = part {
                            let Ok(w) = self.types.part(witness, *i) else {
                                continue;
                            };
                            w
                        } else {
                            witness
                        };
                        let Ok((id, mut args)) = self.types.method(target, *trait_id, *index)
                        else {
                            continue;
                        };
                        args.extend_from_slice(extra);
                        let method = intern(&mut self.functions, (id, args));
                        format!("PTR(&f{method})")
                    }
                    Slot::Size(i) | Slot::Align(i) => {
                        let Ok(ty) = self.types.part(witness, *i) else {
                            continue;
                        };
                        let Ok(layout) = self.types.layout(ty) else {
                            continue;
                        };
                        let n = if matches!(self.slots[col], Slot::Size(_)) {
                            layout.size()
                        } else {
                            layout.align()
                        };
                        format!("{n}ULL")
                    }
                };
                self.init
                    .push_str(&format!("witnesses[{row}][{col}]={value};\n"));
            }
        }
    }

    // Inside WithWitness, the hidden type can affect local layouts and
    // generic calls. Specialize the scope for each reachable implementation
    // and select the correct scope by table identity at runtime.
    pub fn open_witness<'a>(
        &mut self,
        frame: &mut Frame,
        pointer: Operand,
        trait_id: ItemId,
        terms: mir::List<'a, mir::Term<'a>>,
        locals: mir::List<'_, Ty>,
        body: Body<'_>,
    ) {
        if self.opened_at.is_none() {
            self.opened_at = Some(self.tables.len());
        }
        let mut args = Vec::new();
        for i in 0..frame.env.len() {
            args.push(frame.env.lookup(i).unwrap());
        }
        let outer_locals = frame.locals.len();
        for row in 0..self.tables.len() {
            let witness = self.tables[row];
            let View::Witness(id) = self.types.view(witness) else {
                panic!("expected a trait witness");
            };
            let Some(Declaration::Impl(implementation)) = self.types.declaration(id) else {
                panic!("missing implementation");
            };
            if implementation.trait_id != trait_id {
                continue;
            }
            args.push(witness);
            let generics = Generics {
                parameter_count: args.len() as u32,
                terms: terms.clone(),
            };
            let env = self.types.instantiate(&generics, &args).unwrap();
            args.pop();
            let outer = std::mem::replace(&mut frame.env, env);
            self.code.push_str(&format!(
                "if ({} == PTR(&witnesses[{row}])) {{\n",
                operand(pointer)
            ));
            self.variables(frame, locals.clone());
            self.body(frame, body.clone());
            self.code.push_str("} else ");
            frame.locals.truncate(outer_locals);
            frame.env = outer;
        }
    }

    pub fn indirect(
        &mut self,
        f: &Frame,
        n: u32,
        pointer: String,
        args: mir::List<'_, Operand>,
    ) -> String {
        let result = self.ctype(f.locals[n as usize]);
        let mut parameters = String::new();
        let mut inputs = String::new();
        for op in args {
            if !inputs.is_empty() {
                inputs.push_str(", ");
                parameters.push_str(", ");
            }
            parameters.push_str(&self.ctype(f.ty(op)));
            inputs.push_str(&self.value(f, op));
        }
        if parameters.is_empty() {
            parameters.push_str("void");
        }
        format!("v{n} = (({result} (*)({parameters}))(uintptr_t)({pointer}))({inputs});")
    }
}
