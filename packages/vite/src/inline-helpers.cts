'use strict';

// OXC imports its helpers from `@oxc-project/runtime`, which a plugin of Vite resolves only while the built-in transform
// is on. When it is off, these stand in for the helpers that decorators and `using` need.
const HELPERS: Record<string, string> = {
  decorate: 'decorate(decorators,target,key,desc){' +
    'const count=arguments.length;' +
    'let result=count<3?target:desc===null?desc=Object.getOwnPropertyDescriptor(target,key):desc;' +
    'if(typeof Reflect==="object"&&typeof Reflect.decorate==="function")result=Reflect.decorate(decorators,target,key,desc);' +
    'else for(let i=decorators.length-1;i>=0;i--){const d=decorators[i];' +
    'if(d)result=(count<3?d(result):count>3?d(target,key,result):d(target,key))||result}' +
    'return count>3&&result&&Object.defineProperty(target,key,result),result}',
  decorateMetadata: 'decorateMetadata(key,value){' +
    'if(typeof Reflect==="object"&&typeof Reflect.metadata==="function")return Reflect.metadata(key,value)}',
  decorateParam: 'decorateParam(index,decorator){return(target,key)=>decorator(target,key,index)}',
  usingCtx: 'usingCtx(){const none={},stack=[];' +
    'const add=(async,value)=>{' +
    'if(value===null||value===undefined){if(async)stack.push({async});return value}' +
    'if(Object(value)!==value)throw new TypeError("using declarations can only be used with objects, functions, null, or undefined.");' +
    'const dispose=(async?value[Symbol.asyncDispose]:undefined)??value[Symbol.dispose];' +
    'if(typeof dispose!=="function")throw new TypeError("Object is not disposable.");' +
    'stack.push({async,value,dispose});return value};' +
    'return{e:none,u:value=>add(false,value),a:value=>add(true,value),d(){let error=this.e;' +
    'const fail=next=>{error=error===none?next:typeof SuppressedError==="function"?new SuppressedError(next,error):' +
    'Object.assign(new Error("An error was suppressed during disposal."),{name:"SuppressedError",error:next,suppressed:error})};' +
    'const run=()=>{while(stack.length>0){const entry=stack.pop();' +
    'try{const result=entry.dispose?.call(entry.value);' +
    'if(entry.async)return Promise.resolve(result).then(run,reason=>{fail(reason);return run()})}catch(reason){fail(reason)}}' +
    'if(error!==none)throw error};return run()}}}',
};

/** Returns one line that defines the helpers, or null when one of them is not known here. */
export function inlineHelpers(used: Record<string, unknown> | undefined): string | null {
  const names = Object.keys(used ?? {});
  if (names.some(name => !Object.hasOwn(HELPERS, name))) return null;
  return names.length === 0 ? '' : `const babelHelpers={${names.map(name => HELPERS[name]).join(',')}};\n`;
}

module.exports = { inlineHelpers };
