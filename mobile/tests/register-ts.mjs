import fs from 'node:fs';
import * as moduleApi from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function resolveTsSpecifier(specifier, parentURL) {
  if (
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    !path.extname(specifier) &&
    parentURL?.startsWith('file:')
  ) {
    const parentDir = path.dirname(fileURLToPath(parentURL));
    for (const ext of ['.ts', '.tsx']) {
      const candidate = path.resolve(parentDir, `${specifier}${ext}`);
      if (fs.existsSync(candidate)) {
        return pathToFileURL(candidate).href;
      }
    }
  }
  return null;
}

if (typeof moduleApi.registerHooks === 'function') {
  moduleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = resolveTsSpecifier(specifier, context.parentURL);
      return nextResolve(resolved ?? specifier, context);
    },
  });
} else if (typeof moduleApi.register === 'function') {
  const hookSource = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { fileURLToPath, pathToFileURL } from 'node:url';
    export async function resolve(specifier, context, nextResolve) {
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && !path.extname(specifier) && context.parentURL?.startsWith('file:')) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        for (const ext of ['.ts', '.tsx']) {
          const candidate = path.resolve(parentDir, specifier + ext);
          if (fs.existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
      return nextResolve(specifier, context);
    }
  `;
  moduleApi.register(`data:text/javascript,${encodeURIComponent(hookSource)}`);
}
