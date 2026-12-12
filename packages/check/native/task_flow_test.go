package main

import (
	"os"
	"strings"
	"testing"
)

const taskExample = `const max=20
export interface Queue { submit<A>(work:()=>A):Promise<A> }
export const queue=({limit,delay}:{limit?:number;delay?:number}={}):Queue=>{
 limit ||= max
 if(limit===Infinity){return {submit:async (work)=>work()}}
 const active:Set<{}>=new Set()
 const start=async <R>(f:()=>R,p?:Promise<R>,send?:(item:R)=>void):Promise<R>=>{
 if(active.size>=(limit as number)){
 p ||= new Promise<R>((done)=>(send=done))
 setTimeout(()=>start(f,p,send))
 return p
 }
 const token={}
 active.add(token)
 const item=await f()
 if(delay){setTimeout(()=>active.delete(token),delay)}else{active.delete(token)}
 if(send){send(item);return p as Promise<R>}else{return item}
 }
 return {submit:start}
}`

func TestTaskFlow(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/task_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	check := func(t *testing.T, src string, ok bool) {
		t.Helper()
		got, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": src})
		if (len(ds) == 0) != ok || (got.Independent == 1) != ok {
			t.Fatalf("%+v %+v", got, ds)
		}
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := taskExample
			if a[0] == "wrong" {
				src = strings.Replace(src, "new Promise<R>", "new Promise<number>", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "active.size", "active.length", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "send(item)", "send(42)", 1)
			}
			check(t, src, row == "valid\tvalid\tvalid")
		})
	}
	for old, repl := range map[string]string{
		"limit===Infinity": "max===min",
		"const start=":     "const other=async <U>(work:()=>U):Promise<U>=>{const res=await work();return res};const start=",

		"start(f,p,send)": "start(p,f,send)", "if(send)": "if(delay)", "limit ||= max": "limit ||= 'x'", "submit:start": "other:start", "work()": "work(1)", "return item": "return 1", "Promise<A>": "Promise<string>", "send=done": "send=42", "p as Promise<R>": "p", "active.add(token)": "active.add(null)", "await f()": "await f(42)", "limit?:number": "limit:number", "p ||=": "p ||", "delay?:number": "delay?:boolean",
	} {
		t.Run(old, func(t *testing.T) {
			src := strings.Replace(taskExample, old, repl, 1)
			if old == "limit===Infinity" {
				src = "const min=10\n" + src
			}
			if old == "const start=" {
				src = strings.Replace(src, "()=>start(", "()=>other(", 1)
			}
			check(t, src, false)
		})
	}
}

func TestTaskFlowDepth(t *testing.T) {
	for _, depth := range []int{11, 12} {
		src := strings.Replace(taskExample, "limit===Infinity", strings.Repeat("(", depth)+"limit===Infinity"+strings.Repeat(")", depth), 1)
		got, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": src})
		if len(ds) != 0 || (got.Independent == 1) != (depth == 11) {
			t.Fatalf("depth %d: %+v %+v", depth, got, ds)
		}
	}
}
