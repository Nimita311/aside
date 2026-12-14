import {realpathSync} from 'node:fs';
import {isAbsolute, posix, relative, resolve, sep} from 'node:path';
import {assertManagedPath, isInside} from './managed-path.js';

// Look up alternate file spellings only where they could refer to this target.
// Native realpath preserves distinct names on case-sensitive volumes and
// discovers the actual directory-entry spelling on case-insensitive volumes.
export function managedFileAliasResolver(root: string, roots: readonly string[], targetPath: string | undefined, attachmentDirectory: string | undefined,
  report: (message: string) => void): (path: string) => string | undefined {
  const key = (path: string) => path.normalize('NFC').toLowerCase();
  const targetKey = targetPath && key(targetPath);
  const attachmentKey = attachmentDirectory && key(attachmentDirectory);
  const rootParts = roots.map(path => path.split(sep));
  const cache = new Map<string, string | undefined>();
  let physicalRoot: string | undefined;
  return path => {
    const absolute = isAbsolute(path);
    const parts = path.split(absolute ? sep : '/');
    const prefix = absolute ? rootParts.find(root => parts.length > root.length
      && root.every((part, index) => key(part) === key(parts[index]))) : [];
    if (prefix === undefined) return;
    const candidate = parts.slice(prefix.length).join('/');
    if (!absolute && candidate === targetPath) return;
    if (key(candidate) !== targetKey && key(posix.dirname(candidate)) !== attachmentKey) return;
    if (cache.has(path)) return cache.get(path);
    try {
      physicalRoot ??= realpathSync.native(root);
      if (absolute && realpathSync.native(parts.slice(0, prefix.length).join(sep)) !== physicalRoot) return;
      const managed = assertManagedPath(root, resolve(root, candidate), 'file');
      const physical = realpathSync.native(managed);
      if (isInside(physicalRoot, physical)) cache.set(path, relative(physicalRoot, physical).split(sep).join('/'));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EINVAL'].includes(code ?? '')) {
        report(`Incoming references could not be fully checked for file path ${path}.`);
      }
    }
    if (!cache.has(path)) cache.set(path, undefined);
    return cache.get(path);
  };
}
