package main

import (
	"os"
	"strings"
	"testing"
)

const chunkExample = `const merge=(prev:ArrayBuffer|undefined, next:Uint8Array<ArrayBuffer>):Uint8Array<ArrayBuffer>=>{
  if (!prev) { return next }
  const arr=new Uint8Array<ArrayBuffer>(new ArrayBuffer(prev.byteLength + next.byteLength))
  arr.set(new Uint8Array(prev),0)
  arr.set(next,prev.byteLength)
  return arr
}
const capacity=32*8
export const collect=async (stream:ReadableStream<Uint8Array<ArrayBuffer>>|null, hash:(body:Uint8Array<ArrayBuffer>)=>ArrayBuffer|Promise<ArrayBuffer>):Promise<string|null>=>{
  if (!stream) {return null}
  let result:ArrayBuffer|undefined=undefined
  let chunk:Uint8Array<ArrayBuffer>|undefined
  let count=0
  const digest=async (body:Uint8Array<ArrayBuffer>)=>{
    result=await hash(merge(result,body))
  }
  const reader=stream.getReader()
  for (;;) {
    const {value,done}=await reader.read()
    if (done) {break}
    let offset=0
    while (offset<value.byteLength) {
      const remaining=value.byteLength-offset
      if (count===0 && remaining>=capacity) {
        await digest(value.subarray(offset,offset+capacity))
        offset+=capacity
        continue
      }
      const size=count+remaining
      if (size<capacity) {
        if (!chunk) { chunk=value.slice(offset) }
        else {
          if (chunk.byteLength<size) {
            const grown=new Uint8Array<ArrayBuffer>(new ArrayBuffer(Math.min(capacity, Math.max(size,chunk.byteLength*2))))
            grown.set(chunk.subarray(0,count))
            chunk=grown
          }
          chunk.set(value.subarray(offset),count)
        }
        count=size
        break
      }
      if (chunk?.byteLength!==capacity) {
        const grown=new Uint8Array<ArrayBuffer>(new ArrayBuffer(capacity))
        if (chunk) {grown.set(chunk.subarray(0,count))}
        chunk=grown
      }
      chunk.set(value.subarray(offset,offset+capacity),count)
      await digest(chunk)
      count=0
      offset+=capacity
    }
  }
  if (chunk && count>0) { await digest(chunk.subarray(0,count)) }
  if (!result) {return null}
  return Array.prototype.map.call(new Uint8Array(result),(x)=>x.toString(16).padStart(2,'0')).join('')
}`

func TestChunkFlow(t *testing.T) {
	table, err := os.ReadFile("../../../verification/pict/chunk_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	check := func(t *testing.T, source string, valid bool) {
		t.Helper()
		got, ds := moduleFixture(t, "check", "no", map[string]string{"chunk.ts": source})
		if (got.Independent == 1) != valid || (len(ds) == 0) != valid {
			t.Fatalf("%+v %+v", got, ds)
		}
	}
	for _, row := range strings.Split(strings.TrimSpace(string(table)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			source := chunkExample
			fields := strings.Fields(row)
			if fields[0] == "wrong" {
				source = strings.Replace(source, "if (done) {break}", "if (!done) {break}", 1)
			}
			if fields[1] == "wrong" {
				source = strings.Replace(source, "chunk=value.slice(offset)", "chunk=value.slice('wrong')", 1)
			}
			if fields[2] == "wrong" {
				source = strings.Replace(source, "await digest(chunk)", "await digest(count)", 1)
			}
			check(t, source, row == "valid\tvalid\tvalid")
		})
	}
	for old, new := range map[string]string{
		"prev.byteLength": "prev.missing", "reader.read()": "reader.read(1)", "chunk?.byteLength": "chunk.byteLength", "!==capacity": "===capacity",
		"chunk=grown": "chunk=count", "offset+=capacity": "offset+='x'", "Math.max": "Math.unknown",
		"await hash(merge(result,body))": "await hash(result)", "padStart(2,'0')": "padStart(absent,'0')",
		"await digest(chunk.subarray(0,count))": "await digest(chunk.subarray('x',count))",
	} {
		t.Run(old, func(t *testing.T) { check(t, strings.Replace(chunkExample, old, new, 1), false) })
	}
}

func TestChunkFlowNarrowingDiagnostics(t *testing.T) {
	for name, source := range map[string]string{
		"array buffer annotation": strings.Replace(chunkExample, "const arr=", "const arr:Uint8Array=", 1),
		"explicit undefined binding": strings.Replace(
			strings.Replace(chunkExample, "let chunk:Uint8Array<ArrayBuffer>|undefined", "let chunk:Uint8Array<ArrayBuffer>|undefined=undefined", 1),
			"let count=0", "if (chunk) {chunk.set(new Uint8Array(0))}\nlet count=0", 1),
		"closure-only write":      strings.Replace(chunkExample, "return Array.prototype", "if (result.byteLength>0) {return null}\nreturn Array.prototype", 1),
		"await callback value": chunkExample + `
export const other=async (input:number):Promise<void>=>{
  const f=async (x:number)=>{const n=x+1;if(n>0){return}}
  if(input>0){return await f}
}`,
		"block-scoped callback leak": chunkExample + `
export const leaked=async (input:number):Promise<void>=>{
  if(input>0){
    const inner=async (x:number)=>{const n=x+1;if(n>0){return}}
    await inner(input)
  }
  await inner(input)
}`,
	} {
		t.Run(name, func(t *testing.T) {
			stats, ds := moduleFixture(t, "check", "no", map[string]string{"chunk.ts": source})
			if stats.Independent != 0 || len(ds) == 0 {
				t.Fatalf("%+v %+v", stats, ds)
			}
		})
	}
}
