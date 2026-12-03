import loader from './loader.cjs';

export const {
  register,
  unregister,
  createHooks,
  transformFile,
  LoaderFsCache,
} = loader;

export default loader;
