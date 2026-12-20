import { createRequire } from 'node:module';
import type * as CompilerApi from '../index.js';

const require = createRequire(import.meta.url);
const mod = require('./compiler.cjs') as typeof CompilerApi;

export const { compile, compileBatch, createProject, disposeCompilePool, emitDeclaration, verifyErasure } = mod;
