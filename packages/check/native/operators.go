package main

import "strconv"

// Array literals become tuples only in a tuple context. In particular, an
// inferred array variable cannot later be used as a fixed-length tuple.
func (s *shapeScope) accepts(n *shapeNode, target *shapeType) bool {
	s.budget--
	if target == nil || s.budget < 0 {
		return false
	}
	if n.tag == "array" && target.tuple != nil {
		if len(n.kids) != len(target.tuple) {
			return false
		}
		for i, k := range n.kids {
			if !s.accepts(k, target.tuple[i]) {
				return false
			}
		}
		return true
	}
	if n.tag == "object" && target.fields != nil {
		if len(n.kids) != len(target.fields) {
			return false
		}
		for _, k := range n.kids {
			if !s.accepts(k.kids[0], target.fields[k.text]) {
				return false
			}
		}
		return true
	}
	if target.keys != nil && n.tag == "literal" && n.text == "string" {
		return target.keys[n.raw]
	}
	return s.fits(s.resolve(n), target)
}

func (t *shapeType) at(raw string) *shapeType {
	i, err := strconv.ParseUint(raw, 10, 31)
	if err != nil {
		return nil
	}
	if t.elem != nil {
		return t.elem
	}
	if i >= uint64(len(t.tuple)) {
		return nil
	}
	return t.tuple[i]
}

func (s *shapeScope) keySet(base *shapeType) *shapeType {
	if base == nil || base.fields == nil {
		return nil
	}
	s.budget -= len(base.fields)
	if s.budget < 0 {
		return nil
	}
	keys := make(map[string]bool, len(base.fields))
	for name := range base.fields {
		keys[name] = true
	}
	return &shapeType{keys: keys}
}

func (s *shapeScope) lookup(base, index *shapeType) *shapeType {
	if base == nil || index == nil {
		return nil
	}
	var mask uint8
	if index.mask == 1 {
		if base.elem != nil {
			return base.elem
		}
		for _, t := range base.tuple {
			s.budget--
			if t.mask == 0 || s.budget < 0 {
				return nil
			}
			mask = uint8(verifiedJoin(uint64(mask), uint64(t.mask)))
		}
	} else if index.keys != nil {
		for key := range index.keys {
			s.budget--
			t := base.fields[key]
			if t == nil || s.budget < 0 {
				return nil
			}
			if len(index.keys) == 1 {
				return t
			}
			if t.mask == 0 {
				return nil
			}
			mask = uint8(verifiedJoin(uint64(mask), uint64(t.mask)))
		}
	}
	return shapeMasks[mask]
}

func named(n *shapeNode, name string) bool  { return n.tag == "name" && n.text == name }
func keysOf(n *shapeNode, name string) bool { return n.tag == "keyof" && named(n.kids[0], name) }

// Compile only projections whose operands are bound by this declaration.
// No AST is reinterpreted in an importing module's lexical scope.
func projection(body *shapeNode, param string) (string, *shapeType) {
	switch body.tag {
	case "keyof":
		if keysOf(body, param) {
			return "keys", nil
		}
	case "lookup":
		if named(body.kids[0], param) && keysOf(body.kids[1], param) {
			return "values", nil
		}
	case "mapped":
		if body.text == param || !keysOf(body.kids[0], param) {
			break
		}
		value := body.kids[1]
		if value.tag == "lookup" && named(value.kids[0], param) && named(value.kids[1], body.text) {
			return "copy", nil
		}
		if mask := primitiveMask(value); mask != 0 {
			return "map", shapeMasks[mask]
		}
	}
	return "", nil
}

func (s *shapeScope) project(op string, base, value *shapeType) *shapeType {
	if base == nil || base.fields == nil {
		return nil
	}
	switch op {
	case "keys":
		return s.keySet(base)
	case "values":
		return s.lookup(base, s.keySet(base))
	case "pick":
		return s.lookup(base, value)
	case "copy":
		return base
	case "map":
		s.budget -= len(base.fields)
		if s.budget < 0 {
			return nil
		}
		fields := make(map[string]*shapeType, len(base.fields))
		for name := range base.fields {
			fields[name] = value
		}
		return &shapeType{fields: fields}
	}
	return nil
}

func (s *shapeScope) mapped(n *shapeNode) *shapeType {
	source := n.kids[0]
	if source.tag == "keyof" && source.kids[0].tag == "name" {
		op, v := projection(n, source.kids[0].text)
		if op != "" {
			return s.project(op, s.resolve(source.kids[0]), v)
		}
	}
	keys := s.resolve(source)
	if keys == nil || keys.keys == nil {
		return nil
	}
	s.budget -= len(keys.keys)
	if s.budget < 0 {
		return nil
	}
	v := n.kids[1]
	mask := primitiveMask(v)
	if mask == 0 && !named(v, n.text) {
		return nil
	}
	fields := make(map[string]*shapeType, len(keys.keys))
	for name := range keys.keys {
		if mask != 0 {
			fields[name] = shapeMasks[mask]
		} else {
			fields[name] = &shapeType{keys: map[string]bool{name: true}}
		}
	}
	return &shapeType{fields: fields}
}

// Restrict overloads to primitive signatures whose parameters and result
// are covered by the checked implementation. Never expose its wider signature.
func (s *shapeScope) attachOverloads(impl *shapeNode, decls []*shapeNode) bool {
	fn := s.funcs[impl.text]
	if len(fn.vars) != 0 || fn.result.mask == 0 {
		return false
	}
	var general []shapeSignature
	for _, d := range decls {
		if d.kids[0] != nil {
			return false
		}
		args := []*shapeNode{d.kids[1]}
		if args[0].tag == "args" {
			args = args[0].kids
		}
		if len(args) != len(fn.inputs) {
			return false
		}
		sig := shapeSignature{}
		specialized := false
		seen := map[string]bool{}
		for i, a := range args {
			input := s.resolve(a.kids[0])
			literal := a.kids[0].tag == "key"
			specialized = specialized || literal
			if seen[a.text] || input == nil || input.mask == 0 && !literal || fn.inputs[i].mask == 0 || !s.fits(input, fn.inputs[i]) {
				return false
			}
			seen[a.text] = true
			sig.inputs = append(sig.inputs, input)
		}
		sig.result = s.resolve(d.kids[2])
		if sig.result == nil || sig.result.mask == 0 || !s.fits(sig.result, fn.result) {
			return false
		}
		if specialized {
			fn.overloads = append(fn.overloads, sig)
		} else {
			general = append(general, sig)
		}
	}
	// TypeScript tries specialized literal signatures before ordinary ones.
	fn.overloads = append(fn.overloads, general...)
	s.funcs[impl.text] = fn
	return true
}

func (s *shapeScope) overloadedCall(sigs []shapeSignature, args []*shapeNode) *shapeType {
	if args[0].tag == "typeArgs" || len(args) != len(sigs[0].inputs) {
		return nil
	}
	actual := make([]*shapeType, len(args))
	for i, n := range args {
		actual[i] = s.resolve(n)
		// A widened union may have narrowed to an earlier overload at this call.
		if t := actual[i]; t == nil || t.mask == 0 || t.mask&(t.mask-1) != 0 {
			return nil
		}
	}
next:
	for _, sig := range sigs {
		for i, t := range actual {
			if keys := sig.inputs[i].keys; keys != nil {
				if t.mask != 2 {
					continue next
				}
				if args[i].tag != "literal" {
					return nil
				}
				if !keys[args[i].raw] {
					continue next
				}
				continue
			}
			if !s.fits(t, sig.inputs[i]) {
				continue next
			}
		}
		return sig.result
	}
	return nil
}
