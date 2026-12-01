/* The addons import Node-API and V8 from the executable that loads them. The import library names
   it node.exe; under another name, such as an embedder's, the delayed import is pointed at the
   running executable instead. */
#ifdef _WIN32
#include <windows.h>
#include <delayimp.h>
#include <string.h>

static FARPROC WINAPI tmt_load_host(unsigned int event, DelayLoadInfo *info) {
  if (event != dliNotePreLoadLibrary || _stricmp(info->szDll, "node.exe") != 0) return NULL;
  return (FARPROC)GetModuleHandle(NULL);
}

const PfnDliHook __pfnDliNotifyHook2 = tmt_load_host;
#endif
