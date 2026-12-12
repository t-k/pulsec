package main

// Primitive bit positions match verification/lean/Shape.lean. A nil type
// declines a derivation, including an empty intersection or unreachable arm.
type shapeType struct {
	mask     uint8
	variable bool
	bound    uint8
	fields   map[string]*shapeType
	elem     *shapeType
}

var shapeMasks = [8]*shapeType{nil, {mask: 1}, {mask: 2}, {mask: 3}, {mask: 4}, {mask: 5}, {mask: 6}, {mask: 7}}

func primitiveType(name string) *shapeType {
	switch name {
	case "number":
		return shapeMasks[1]
	case "string":
		return shapeMasks[2]
	case "boolean":
		return shapeMasks[4]
	}
	return nil
}

type shapeScope struct {
	values, aliases, locals, params map[string]*shapeType
	funcs                           map[string]shapeSignature
	generic                         map[string]shapeTemplate
	exports                         map[string]bool
	budget                          int
}

func newShapeScope() *shapeScope {
	return &shapeScope{values: map[string]*shapeType{}, funcs: map[string]shapeSignature{}, aliases: map[string]*shapeType{}, generic: map[string]shapeTemplate{}, exports: map[string]bool{}, budget: 32768}
}

// Bound work on repeated structural comparisons of shared subtrees.
func (s *shapeScope) fits(x, y *shapeType) bool {
	s.budget--
	if s.budget < 0 || x == nil || y == nil {
		return false
	}
	if x == y {
		return true
	}
	if x.mask != 0 {
		return x.mask&y.mask == x.mask
	}
	if x.elem != nil {
		return s.fits(x.elem, y.elem)
	}
	if y.fields == nil || len(x.fields) != len(y.fields) {
		return false
	}
	for name, t := range x.fields {
		if !s.fits(t, y.fields[name]) {
			return false
		}
	}
	return true
}

func (s *shapeScope) resolve(n *shapeNode) *shapeType {
	s.budget--
	if s.budget < 0 {
		return nil
	}
	k := n.kids
	switch n.tag {
	case "name":
		if t := primitiveType(n.text); t != nil {
			return t
		}
		if v := s.params[n.text]; v != nil {
			return v
		}
		return s.aliases[n.text]
	case "apply":
		t, ok := s.generic[n.text]
		if !ok || s.params[n.text] != nil || len(k) != len(t.vars) {
			return nil
		}
		b := substitutions{}
		for i, v := range t.vars {
			b[v] = s.resolve(k[i])
		}
		return s.instantiate(t, b)
	case "arrayType":
		if e := s.resolve(k[0]); e != nil {
			return &shapeType{elem: e}
		}
	case "objectType", "object":
		if len(k) == 0 {
			return nil
		}
		fields := make(map[string]*shapeType, len(k))
		for _, f := range k {
			t := s.resolve(f.kids[0])
			if t == nil {
				return nil
			}
			fields[f.text] = t
		}
		return &shapeType{fields: fields}
	case "union", "intersection":
		a, b := s.resolve(k[0]), s.resolve(k[1])
		if a == nil || b == nil {
			return nil
		}
		if a.mask != 0 && b.mask != 0 {
			if n.tag == "union" {
				return shapeMasks[a.mask|b.mask]
			}
			return shapeMasks[a.mask&b.mask]
		}
		if n.tag == "intersection" && a.fields != nil && b.fields != nil {
			s.budget -= len(a.fields) + len(b.fields)
			if s.budget < 0 {
				return nil
			}
			fields := make(map[string]*shapeType, len(a.fields)+len(b.fields))
			for key, t := range a.fields {
				fields[key] = t
			}
			for key, t := range b.fields {
				if fields[key] != nil {
					return nil
				}
				fields[key] = t
			}
			return &shapeType{fields: fields}
		}
	case "literal":
		return primitiveType(n.text)
	case "ref":
		if v := s.locals[n.text]; v != nil {
			return v
		}
		return s.values[n.text]
	case "array":
		if len(k) == 0 {
			return nil
		}
		first := s.resolve(k[0])
		if first == nil || len(k) > 1 && first.mask == 0 {
			return nil
		}
		for _, v := range k[1:] {
			if s.resolve(v) != first {
				return nil
			}
		}
		return &shapeType{elem: first}
	case "get":
		if base := s.resolve(k[0]); base != nil {
			return base.fields[n.text]
		}
	case "index":
		if base := s.resolve(k[0]); base != nil {
			return base.elem
		}
	case "guard":
		old := s.locals[n.text]
		if old == nil || old.mask == 0 {
			return nil
		}

		test := primitiveType(k[0].text).mask
		yes, no := shapeMasks[old.mask&test], shapeMasks[old.mask&^test]
		if yes == nil || no == nil {
			return nil
		}
		s.locals[n.text] = yes
		a := s.resolve(k[1])
		s.locals[n.text] = no
		b := s.resolve(k[2])
		s.locals[n.text] = old
		if a != nil && b != nil && a.mask != 0 && b.mask != 0 {
			return shapeMasks[a.mask|b.mask]
		}
	case "call":
		fn, ok := s.funcs[n.text]
		if !ok || s.locals[n.text] != nil {
			return nil
		}
		if k[0].tag == "typeArgs" {
			return s.explicitCall(fn, k[0].kids, k[1:])
		}
		if len(k) != len(fn.inputs) {
			return nil
		}
		b := substitutions{}
		for i, input := range fn.inputs {
			if !s.match(input, s.resolve(k[i]), b) {
				return nil
			}
		}
		return s.instantiate(fn.shapeTemplate, b)
	}
	return nil
}

func checkShapes(text string) bool {
	return newShapeScope().check(text, false)
}

func (s *shapeScope) check(text string, allowTypes bool) bool {
	nodes, ok := parseShapes(text)
	if !ok {
		return false
	}
	closed := false
	for _, n := range nodes {
		if _, dup := s.exports[n.text]; dup {
			return false
		}
		s.exports[n.text] = n.exported
		k := n.kids
		switch n.tag {
		case "alias":
			if len(k) == 1 {
				t := s.resolve(k[0])
				if t == nil {
					return false
				}
				s.aliases[n.text] = t
			} else {
				t, valid := s.template(k[0], k[1])
				if !valid {
					return false
				}
				s.generic[n.text] = t
			}
		case "func":
			if !s.function(n) {
				return false
			}
			closed = true
		case "const":
			actual := s.resolve(k[1])
			if actual == nil {
				return false
			}
			if k[0] != nil {
				target := s.resolve(k[0])
				if !s.fits(actual, target) {
					return false
				}
				actual = target
			}
			s.values[n.text] = actual
			closed = true
		default:
			return false
		}
	}
	return closed || allowTypes
}
