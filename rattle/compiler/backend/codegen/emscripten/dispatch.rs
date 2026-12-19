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
            inputs.push_str(&operand(op));
        }
        if parameters.is_empty() {
            parameters.push_str("void");
        }
        format!("v{n} = (({result} (*)({parameters}))(uintptr_t)({pointer}))({inputs});")
    }
}
