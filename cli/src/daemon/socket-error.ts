import { errorMessage } from '../core/error.js';

export class DaemonSocketError extends Error {
  readonly code: string | undefined;

  constructor(step: 'bind' | 'connect to' | 'complete the handshake on', path: string, cause: unknown) {
    const errno = (cause as NodeJS.ErrnoException | undefined)?.code;
    const code = typeof errno === 'string' ? errno : undefined;
    const detail = code ? ` (${code}).` : `: ${errorMessage(cause)}`;
    const hint = code === 'EPERM' ? ' If this command runs in a host tool sandbox, check that `aside` is on its allowlist.' : '';
    super(`Cannot ${step} the aside daemon socket at ${path}${detail}${hint}`, { cause });
    this.code = code;
  }
}
