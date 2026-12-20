import * as fs from 'node:fs';
import * as path from 'node:path';
import { AuthFailure, NON_INTERACTIVE_CONF } from './conanAuth';

/** The result of `conan remote login` or `conan remote logout`. */
export interface ConanLoginResult {
  readonly succeeded: boolean;
  /** The user that Conan has for the remote after the command, if Conan reported it. */
  readonly user?: string;
  /** Conan has a token for `user` after the command. */
  readonly authenticated: boolean;
  /** For a failure, the end of Conan's log. It never contains the password. */
  readonly error?: string;
  /** For a failure, the authentication problem, if Conan's log shows one. */
  readonly authFailure?: AuthFailure;
}

/*
 * The parts of a log-in that do not run Conan. The password goes to Conan only in the environment of
 * the one `conan remote login` process (see passwordVariable). It is never on a command line, in a
 * file or in the log.
 */

/** The text that replaces the password if it occurs in Conan's log. */
export const MASK = '******';

/**
 * The pattern that matches only `remote`. `conan remote login` and `logout` take an fnmatch
 * pattern, so the characters *, ? and [ go in brackets.
 */
export function remotePattern(remote: string): string {
  return remote.replace(/[*?[]/g, c => `[${c}]`);
}

/**
 * The environment variable that Conan reads the password of `remote` from
 * (conan/internal/rest/remote_credentials.py). Python on Windows reads the environment without case,
 * so the case of the name is not important. Throws if the remote name cannot be part of a variable
 * name.
 */
export function passwordVariable(remote: string): string {
  if (remote === '' || remote.includes('=') || remote.includes('\0')) {
    throw new Error(`The extension cannot give Conan a password for the remote '${remote}', because of the characters in its name.`);
  }

  return 'CONAN_PASSWORD_' + remote.replace(/-/g, '_').toUpperCase();
}

/**
 * The arguments of `conan remote login`. The options come before "--", so that a remote or a user
 * name that starts with "-" is not read as an option. There is no password argument.
 */
export function loginArguments(remote: string, user: string): string[] {
  return ['remote', 'login', '-cc', NON_INTERACTIVE_CONF, '--format=json', '--', remotePattern(remote), user];
}

/** The arguments of `conan remote logout`. */
export function logoutArguments(remote: string): string[] {
  return ['remote', 'logout', '-cc', NON_INTERACTIVE_CONF, '--format=json', '--', remotePattern(remote)];
}

/** Replaces each occurrence of `secret` in `line` with MASK. */
export function redact(line: string, secret: string | undefined): string {
  return secret ? line.split(secret).join(MASK) : line;
}

/**
 * The remote names that the pattern of `remote` also matches. On Windows, fnmatch ignores case and
 * treats / and \ as the same character.
 */
export function otherMatches(remotes: readonly string[], remote: string, platform: NodeJS.Platform = process.platform): string[] {
  const key = (name: string) => platform === 'win32' ? name.toLowerCase().replace(/\//g, '\\') : name;
  return remotes.filter(name => name !== remote && key(name) === key(remote));
}

/**
 * The files in the Conan home that give Conan credentials before the environment does: the
 * auth_remote.py plug-in and credentials.json. If one of them has credentials for a remote, Conan
 * does not use the password that the extension gives it.
 */
export function credentialFiles(conanHome: string): string[] {
  return [
    path.join(conanHome, 'extensions', 'plugins', 'auth_remote.py'),
    path.join(conanHome, 'credentials.json'),
  ].filter(file => fs.existsSync(file));
}

/**
 * The user and log-in state of `remote` after the command, from the `--format=json` output of
 * `conan remote login` or `logout`.
 */
export function parseLoginResult(json: string, remote: string): { user?: string; authenticated: boolean } {
  try {
    const value: unknown = JSON.parse(json);
    const items = Array.isArray(value) ? value : value !== null && typeof value === 'object' ? Object.values(value) : [];
    for (const item of items) {
      const info = item?.info;
      if (info !== null && typeof info === 'object' && info.name === remote) {
        return {
          ...(typeof info.user_name === 'string' ? { user: info.user_name } : {}),
          authenticated: info.authenticated === true,
        };
      }
    }
  } catch {
    // Not understood: no user.
  }

  return { authenticated: false };
}
