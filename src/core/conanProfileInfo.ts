/**
 * A profile as Conan resolves it (`conan profile show --format=json`), for the details of the Conan
 * Explorer. Ported from VsConan's ConanProfileInfo.cs. Environment values and configuration values
 * whose names suggest a secret are not kept, because agents can read what the extension shows.
 */

/** The text that replaces a value that is not shown. */
export const NOT_SHOWN = '(not shown)';

const SECRET_NAME = /password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|auth/i;
const CREDENTIALS = /:\/\/[^/\s:@]+:[^/\s@]*@/;

export type Pair = readonly [string, string];

export interface ConanProfileInfo {
  readonly settings: readonly Pair[];
  /** Settings for some packages only, as the pattern and "setting=value". */
  readonly packageSettings: readonly Pair[];
  readonly options: readonly Pair[];
  /** The tool requirements, as the pattern of the packages and the reference. */
  readonly toolRequires: readonly Pair[];
  readonly conf: readonly Pair[];
  /** The names of the variables of the build and run environments. Their values are not kept. */
  readonly environment: readonly Pair[];
}

/** True if the name of a value suggests a password, a token or another secret. */
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** True if the text has a URL with a user name and a password, such as https://user:password@host. */
export function hasCredentials(text: string): boolean {
  return CREDENTIALS.test(text);
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return value === null || value === undefined ? ''
    : typeof value === 'string' ? value
      : typeof value === 'number' || typeof value === 'boolean' ? String(value)
        : JSON.stringify(value);
}

function pairs(value: unknown): Pair[] {
  return isObject(value) ? Object.entries(value).map(([key, entry]) => [key, text(entry)] as const) : [];
}

/** A dictionary of a pattern to a dictionary or a list, as the pattern and each value. */
function nested(value: unknown): Pair[] {
  if (!isObject(value)) {
    return [];
  }

  return Object.entries(value).flatMap(([pattern, entry]): Pair[] =>
    isObject(entry) ? Object.entries(entry).map(([key, item]) => [pattern, `${key}=${text(item)}`] as const)
      : Array.isArray(entry) ? entry.map(item => [pattern, text(item)] as const)
        : [[pattern, text(entry)]]);
}

/**
 * The variable names of an environment, which Conan gives as text with a line for each variable,
 * for example "PATH+=(path)C:/tools". The values can have secrets, so they are not kept.
 */
function environmentNames(profile: Json, key: string, label: string): Pair[] {
  const value = profile[key];
  const names = isObject(value) ? Object.keys(value)
    : typeof value === 'string'
      ? value.split(/[\r\n]+/).map(line => /^\s*([^=+!\s]+)/.exec(line)?.[1] ?? '').filter(name => name !== '')
      : [];
  return [...new Set(names)].map(name => [`${label} environment`, `${name} = ${NOT_SHOWN}`] as const);
}

/**
 * Reads one context ('host' or 'build') from the output of `conan profile show --format=json`.
 * Undefined if the output does not have that context.
 */
export function parseProfileInfo(json: string, context: 'host' | 'build' = 'host'): ConanProfileInfo | undefined {
  let document: unknown;
  try {
    document = JSON.parse(json);
  } catch {
    return undefined;
  }

  const profile = isObject(document) ? document[context] : undefined;
  if (!isObject(profile)) {
    return undefined;
  }

  return {
    settings: pairs(profile.settings),
    packageSettings: nested(profile.package_settings),
    options: pairs(profile.options),
    toolRequires: nested(profile.tool_requires),
    conf: pairs(profile.conf).map(([name, value]) => isSecretName(name) || hasCredentials(value) ? [name, NOT_SHOWN] as const : [name, value] as const),
    environment: [...environmentNames(profile, 'build_env', 'Build'), ...environmentNames(profile, 'run_env', 'Run')],
  };
}
