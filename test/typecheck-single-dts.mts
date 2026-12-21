import ts from 'typescript';

export function typecheckSingleDts(dtsCode, extraFiles = {}) {
  const files = { 'bundle.d.ts': dtsCode, ...extraFiles };
  const options = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, strict: true, skipDefaultLibCheck: true };
  const host = ts.createCompilerHost(options);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  host.getSourceFile = (name, lang) => {
    const key = name.replace(/^.*\//, '');
    if (Object.hasOwn(files, key)) return ts.createSourceFile(name, files[key], lang, true);
    return origGetSourceFile(name, lang);
  };
  host.fileExists = name => Object.hasOwn(files, name.replace(/^.*\//, '')) || origFileExists(name);
  host.readFile = name => Object.hasOwn(files, name.replace(/^.*\//, '')) ? files[name.replace(/^.*\//, '')] : origReadFile(name);
  const program = ts.createProgram(Object.keys(files), options, host);
  return ts.getPreEmitDiagnostics(program);
}
