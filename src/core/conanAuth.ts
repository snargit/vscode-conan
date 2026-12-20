import { stripEscapes } from './cmakeUsage';

/**
 * The core configuration that stops Conan from asking for input. The extension runs Conan with no
 * console, so a prompt (for example, for a remote's user name and password) would wait for ever.
 * With this configuration, Conan fails with "Conan interactive mode disabled" instead.
 */
export const NON_INTERACTIVE_CONF = 'core:non_interactive=True';

/**
 * The arguments with `-cc core:non_interactive=True` added. Every Conan command accepts `-cc`,
 * except `conan --version`, which gets its arguments unchanged.
 */
export function nonInteractive(args: readonly string[]): string[] {
  if (args.length === 0 || args[0].startsWith('-')) {
    return [...args];
  }

  return [...args, '-cc', NON_INTERACTIVE_CONF];
}

/**
 * Why Conan could not use a remote.
 * - logInNeeded: the remote needs a log-in, and Conan could not ask for one because it runs
 *   non-interactively.
 * - wrongCredentials: Conan got credentials without a prompt (from the environment,
 *   credentials.json or a plug-in), and the remote rejected them.
 * - permissionDenied: the remote accepted the user, but the user does not have permission for the
 *   action.
 */
export type AuthProblem = 'logInNeeded' | 'wrongCredentials' | 'permissionDenied';

/**
 * A failure of a Conan command because a remote needs a log-in, or rejected the credentials. It
 * never has a password: Conan masks a password that it gets from the environment, and the
 * extension does not know one.
 */
export interface AuthFailure {
  readonly remote: string;
  readonly problem: AuthProblem;
  /** For permissionDenied, the user that the remote rejected, if Conan reported it. */
  readonly user?: string;
}

/** A short description for the output channel and the notifications. */
export function describeAuthFailure(failure: AuthFailure): string {
  switch (failure.problem) {
    case 'wrongCredentials':
      return `remote '${failure.remote}' rejected the credentials`;
    case 'permissionDenied':
      return failure.user
        ? `user '${failure.user}' has no permission on remote '${failure.remote}'`
        : `permission denied on remote '${failure.remote}'`;
    default:
      return `log-in needed for remote '${failure.remote}'`;
  }
}

// Conan adds "[Remote: <name>]" to an error that a remote caused (conan/errors.py).
const INTERACTIVE_DISABLED = /Conan interactive mode disabled\. \[Remote: ([^\]]+)\]/;
const AUTHENTICATION_ERROR = /Authentication error in remote '([^']+)'/;
// conan remote login with a wrong password (Conan 2.35).
const WRONG_USER_OR_PASSWORD = /Wrong user or password\. \[Remote: ([^\]]+)\]/;
const PERMISSION_DENIED = /Permission denied for user: '([^']*)'.*\[Remote: ([^\]]+)\]/;
// An information line before the failure: Conan is about to get credentials for this remote.
const NEEDS_AUTHENTICATION = /Remote '([^']+)' (?:needs|requires) authentication, obtaining credentials/;

/**
 * Finds an authentication failure in Conan's log, one line at a time. An error line wins over an
 * information line, and the last error line wins.
 */
export class AuthFailureDetector {
  private failure: AuthFailure | undefined;
  private remoteNeedingAuthentication: string | undefined;
  private interactiveDisabled = false;

  add(line: string): void {
    const text = stripEscapes(line);
    if (!/remote/i.test(text) && !text.includes('interactive mode disabled')) {
      return;
    }

    let match: RegExpExecArray | null;
    if ((match = INTERACTIVE_DISABLED.exec(text))) {
      this.failure = { remote: match[1].trim(), problem: 'logInNeeded' };
    } else if ((match = AUTHENTICATION_ERROR.exec(text) ?? WRONG_USER_OR_PASSWORD.exec(text))) {
      this.failure = { remote: match[1].trim(), problem: 'wrongCredentials' };
    } else if ((match = PERMISSION_DENIED.exec(text))) {
      this.failure = { remote: match[2].trim(), problem: 'permissionDenied', ...(match[1] ? { user: match[1] } : {}) };
    } else if ((match = NEEDS_AUTHENTICATION.exec(text))) {
      this.remoteNeedingAuthentication = match[1].trim();
    } else if (text.includes('Conan interactive mode disabled')) {
      // The error without the remote name, for example from a plug-in.
      this.interactiveDisabled = true;
    }
  }

  /** The failure, or undefined if the log does not show one. */
  get result(): AuthFailure | undefined {
    if (this.failure) {
      return this.failure;
    }

    return this.interactiveDisabled && this.remoteNeedingAuthentication !== undefined
      ? { remote: this.remoteNeedingAuthentication, problem: 'logInNeeded' }
      : undefined;
  }
}
