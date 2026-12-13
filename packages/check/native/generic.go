package main

// Type variables have declaration-local pointer identity. A template stores
// resolved types, so importing it cannot capture names in the caller's scope.
type shapeTemplate struct {
	vars               []*shapeType
	result             *shapeType
	conditional        [8]*shapeType
	element, recursive bool
	op                 string
}

type shapeSignature struct {
	shapeTemplate
	inputs    []*shapeType
	overloads []shapeSignature
}

type substitutions map[*shapeType]*shapeType

func (s *shapeScope) parameters(node *shapeNode) ([]*shapeType, bool) {
	s.params = map[string]*shapeType{}
	if node == nil {
		return nil, true
	}
	nodes := []*shapeNode{node}
	if node.tag == "params" {
		nodes = node.kids
	}
	var vars []*shapeType
	for _, n := range nodes {
		if s.params[n.text] != nil {
			return nil, false
		}
		v := &shapeType{variable: true}
		if len(n.kids) > 0 {
			v.bound = primitiveMask(n.kids[0])
			if v.bound == 0 {
				return nil, false
			}
		}
		s.params[n.text] = v
		vars = append(vars, v)
	}
	return vars, true
}

func primitiveMask(n *shapeNode) uint8 {
	if n.tag == "name" {
		if t := primitiveType(n.text); t != nil {
			return t.mask
		}
	}
	if n.tag == "union" {
		a, b := primitiveMask(n.kids[0]), primitiveMask(n.kids[1])
		if a != 0 && b != 0 {
			return uint8(verifiedJoin(uint64(a), uint64(b)))
		}
	}
	return 0
}

// Evaluate both branches to reject unknown names even in unreachable arms.
// The outer distribution follows Shape.distributive_conditional in Lean.
func conditionalAtom(n *shapeNode, param string, atom uint8) (uint8, bool) {
	k := n.kids
	switch n.tag {
	case "name":
		if n.text == param {
			return atom, true
		}
		if n.text == "never" {
			return 0, true
		}
		if t := primitiveType(n.text); t != nil {
			return t.mask, true
		}
	case "union":
		a, x := conditionalAtom(k[0], param, atom)
		b, y := conditionalAtom(k[1], param, atom)
		return uint8(verifiedJoin(uint64(a), uint64(b))), x && y
	case "conditional":
		test := primitiveMask(k[1])
		if k[0].tag != "name" || k[0].text != param || test == 0 {
			return 0, false
		}
		a, x := conditionalAtom(k[2], param, atom)
		b, y := conditionalAtom(k[3], param, atom)
		if !verifiedDisjoint(uint64(atom), uint64(test)) {
			return a, x && y
		}
		return b, x && y
	}
	return 0, false
}

func (s *shapeScope) template(name string, param, body *shapeNode) (shapeTemplate, bool) {
	if param.tag == "params" && len(param.kids) == 2 && body.tag == "lookup" {
		a, b := param.kids[0], param.kids[1]
		if a.text != b.text && len(a.kids) == 0 && len(b.kids) == 1 && keysOf(b.kids[0], a.text) && named(body.kids[0], a.text) && named(body.kids[1], b.text) {
			return shapeTemplate{op: "pick", vars: []*shapeType{{variable: true}, {variable: true}}}, true
		}
	}
	vars, ok := s.parameters(param)
	defer func() { s.params = nil }()
	t := shapeTemplate{vars: vars}
	if !ok {
		return t, false
	}
	if len(vars) == 1 {
		t.op, t.result = projection(body, param.text)
		if t.op != "" {
			return t, true
		}
	}
	if body.tag != "conditional" {
		t.result = s.resolve(body)
		return t, t.result != nil
	}
	if len(vars) != 1 {
		return t, false
	}
	k := body.kids
	if named(k[0], param.text) && k[1].tag == "arrayType" && k[1].kids[0].tag == "infer" && named(k[3], param.text) {
		u := k[1].kids[0].text
		if u == param.text || u == name {
			return t, false
		}
		t.recursive = k[2].tag == "apply" && k[2].text == name && name != param.text && len(k[2].kids) == 1 && named(k[2].kids[0], u) && vars[0].bound == 0
		t.element = named(k[2], u) || t.recursive
		return t, t.element
	}
	var atoms [3]uint64
	for i, bit := range [3]uint8{1, 2, 4} {
		result, valid := conditionalAtom(body, param.text, bit)
		if !valid {
			return t, false
		}
		atoms[i] = uint64(result)
	}
	for src := 1; src <= 7; src++ {
		t.conditional[src] = shapeMasks[verifiedDistributeCond3(uint64(src), atoms[0], atoms[1], atoms[2])]
	}
	return t, true
}

func (s *shapeScope) instantiate(t shapeTemplate, bindings substitutions) *shapeType {
	for _, v := range t.vars {
		arg := bindings[v]
		if arg == nil || v.bound != 0 && !verifiedFits(uint64(arg.mask), uint64(v.bound)) {
			return nil
		}
	}
	if t.op != "" {
		value := t.result
		if t.op == "pick" {
			value = bindings[t.vars[1]]
		}
		return s.project(t.op, bindings[t.vars[0]], value)
	}
	if t.result == nil {
		if len(t.vars) != 1 {
			return nil
		}
		arg := bindings[t.vars[0]]
		if t.element {
			for depth := 0; arg.elem != nil; depth++ {
				s.budget--
				if depth >= 64 || s.budget < 0 {
					return nil
				}
				arg = arg.elem
				if !t.recursive {
					return arg
				}
			}
			if arg.tuple != nil {
				return s.lookup(arg, shapeMasks[1])
			}
			if arg.mask != 0 {
				return arg
			}
			return nil
		}
		return t.conditional[arg.mask]
	}
	if len(t.vars) == 0 {
		return t.result
	}
	return s.substitute(t.result, bindings)
}

func (s *shapeScope) substitute(t *shapeType, bindings substitutions) *shapeType {
	s.budget--
	if s.budget < 0 {
		return nil
	}
	if t.variable {
		return bindings[t]
	}
	if t.mask != 0 || t.keys != nil {
		return t
	}
	if t.tuple != nil {
		if len(t.tuple) > s.budget {
			return nil
		}
		elems := make([]*shapeType, len(t.tuple))
		for i, v := range t.tuple {
			elems[i] = s.substitute(v, bindings)
			if elems[i] == nil {
				return nil
			}
		}
		return &shapeType{tuple: elems}
	}
	if t.elem != nil {
		e := s.substitute(t.elem, bindings)
		if e == nil {
			return nil
		}
		return &shapeType{elem: e}
	}
	if len(t.fields) > s.budget {
		return nil
	}
	fields := make(map[string]*shapeType, len(t.fields))
	for name, x := range t.fields {
		v := s.substitute(x, bindings)
		if v == nil {
			return nil
		}
		fields[name] = v
	}
	return &shapeType{fields: fields}
}

// Widened masks cannot distinguish two literal candidates nested in records.
// Never merge repeated candidates without their original literal types.
func (s *shapeScope) match(pattern, arg *shapeType, b substitutions) bool {
	s.budget--
	if s.budget < 0 || arg == nil {
		return false
	}
	if pattern.variable {
		if b[pattern] != nil {
			return false
		}
		b[pattern] = arg
		return true
	}
	if pattern.tuple != nil {
		if arg.tuple == nil || len(pattern.tuple) != len(arg.tuple) {
			return false
		}
		for i, x := range pattern.tuple {
			if !s.match(x, arg.tuple[i], b) {
				return false
			}
		}
		return true
	}
	if pattern.mask != 0 || pattern.keys != nil {
		return s.fits(arg, pattern)
	}
	if pattern.elem != nil {
		return s.match(pattern.elem, arg.elem, b)
	}
	if len(pattern.fields) != len(arg.fields) {
		return false
	}
	for key, v := range pattern.fields {
		if !s.match(v, arg.fields[key], b) {
			return false
		}
	}
	return true
}

func (s *shapeScope) function(n *shapeNode) bool {
	param, arg, result, body := n.kids[0], n.kids[1], n.kids[2], n.kids[3]
	if param != nil && param.tag == "params" && len(param.kids) == 2 && arg.tag == "args" && len(arg.kids) == 2 && body.tag == "access" {
		a, b := arg.kids[0], arg.kids[1]
		if a.text != b.text && named(a.kids[0], param.kids[0].text) && named(b.kids[0], param.kids[1].text) && body.kids[0].tag == "ref" && body.kids[0].text == a.text && body.text == b.text {
			// The body projects exactly the field selected by the constrained key.
			if result == nil {
				result = shapeTree("lookup", "", a.kids[0], b.kids[0])
			}
			t, ok := s.template(n.text, param, result)
			if ok && t.op == "pick" {
				s.funcs[n.text] = shapeSignature{shapeTemplate: t, inputs: t.vars}
				return true
			}
		}
	}
	vars, ok := s.parameters(param)
	defer func() { s.params = nil; s.locals = nil }()
	if !ok {
		return false
	}
	args := []*shapeNode{arg}
	if arg.tag == "args" {
		args = arg.kids
	}
	fn := shapeSignature{shapeTemplate: shapeTemplate{vars: vars}}
	s.locals = map[string]*shapeType{}
	for _, a := range args {
		input := s.resolve(a.kids[0])
		if input == nil || s.locals[a.text] != nil {
			return false
		}
		s.locals[a.text] = input
		fn.inputs = append(fn.inputs, input)
	}
	if result != nil {
		fn.result = s.resolve(result)
		if !s.accepts(body, fn.result) {
			return false
		}
	} else {
		fn.result = s.resolve(body)
		if fn.result == nil {
			return false
		}
	}
	s.funcs[n.text] = fn
	return true
}

// Explicit type arguments fix the signature before argument checking.
func (s *shapeScope) explicitCall(fn shapeSignature, types, args []*shapeNode) *shapeType {
	if len(types) != len(fn.vars) || len(args) != len(fn.inputs) {
		return nil
	}
	b := substitutions{}
	for i, v := range fn.vars {
		b[v] = s.resolve(types[i])
		if b[v] == nil {
			return nil
		}
	}
	for i, input := range fn.inputs {
		if !s.accepts(args[i], s.substitute(input, b)) {
			return nil
		}
	}
	return s.instantiate(fn.shapeTemplate, b)
}
