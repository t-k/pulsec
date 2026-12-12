import {createSession,compiler} from './runtime.mjs'
import {resolve} from 'node:path'
function diagnostic(d){
 const ts=compiler()
 const info={code:d.code,category:ts.DiagnosticCategory[d.category].toLowerCase(),message:ts.flattenDiagnosticMessageText(d.messageText,'\n')}
 if(d.file&&d.start!=null){
 const pos=d.file.getLineAndCharacterOfPosition(d.start)
 Object.assign(info,{fileName:resolve(d.file.fileName),start:d.start,length:d.length,line:pos.line+1,column:pos.character+1})
 }
 if(d.relatedInformation)info.related=d.relatedInformation.map(diagnostic)
 return info
}
function evaluate(program){return compiler().getPreEmitDiagnostics(program).map(diagnostic)}
function diagnostics(fn){
 try{return fn()}catch(e){if(e.diagnostics)return e.diagnostics.map(diagnostic);throw e}
}
export function createProject(options={}){
 const session=createSession(options)
 function check(files=[]){
  if(!files.length&&!options.tsconfig)throw new Error('Specify input files or a tsconfig')
  return diagnostics(()=>session.run(files,'check',evaluate))
 }
 return {check,getProgram(files=[]){return session.run(files,'program',program=>program,false)},get stats(){return session.stats}}
}
export function checkFiles(files,options={}){return createProject(options).check(files)}
export function checkText(text,options={}){
 const path=resolve(options.fileName??'input.ts')
 return diagnostics(()=>createSession(options).run([path],'text',evaluate,false,new Map([[path,text]])))
}
