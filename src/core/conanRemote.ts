/**
 * A remote in the Conan home, from `conan remote list --format=json`, and its log-in state, from
 * `conan remote list-users --format=json`. It never has a password or a token: Conan does not
 * report them. A user name and a password in the URL are hidden (see `hideCredentials`).
 */
export interface ConanRemote {
  readonly name: string;
  /** The URL, with any "user:password@" part replaced by "(not shown)@". */
  readonly url: string;
  readonly enabled: boolean;
  readonly verifySsl: boolean;
  /** Conan asks for a log-in before the first request, and does not try anonymous access. */
  readonly forceAuth: boolean;
  readonly recipesOnly: boolean;
  /** The reference patterns that Conan looks for in this remote, or undefined for all. */
  readonly allowedPackages?: readonly string[];
  /** Another type of remote than a Conan server (for example, local-recipes-index), if Conan reported one. */
  readonly remoteType?: string;
  /** The user that Conan has for the remote, or undefined for anonymous. */
  readonly user?: string;
  /** Conan has a token for `user`. */
  readonly authenticated: boolean;
}

/** The text that replaces a hidden value. */
export const HIDDEN = '(not shown)';

/** Replaces a "user:password@" or "token@" part of a URL with "(not shown)@". */
export function hideCredentials(url: string): string {
  return url.replace(/:\/\/[^/\s@]+@/g, `://${HIDDEN}@`);
}

/** The URL uses http, so a password goes to the server without encryption. */
export function isUnencrypted(remote: ConanRemote): boolean {
  return /^http:\/\//i.test(remote.url);
}

/**
 * Joins the outputs of `conan remote list --format=json` and `conan remote list-users
 * --format=json`, in Conan's order of the remotes. Throws if the remote list is not understood. A
 * user list that is not understood gives no users.
 */
export function parseRemotes(remotesJson: string, usersJson?: string): ConanRemote[] {
  let remotes: unknown;
  try {
    remotes = JSON.parse(remotesJson);
  } catch {
    throw new Error("Conan's list of remotes is not in the expected format.");
  }
  if (!Array.isArray(remotes)) {
    throw new Error("Conan's list of remotes is not in the expected format.");
  }

  const users = parseUsers(usersJson);
  return remotes.flatMap((item: Record<string, unknown> | null): ConanRemote[] => {
    const name = item?.name;
    if (typeof name !== 'string' || name === '') {
      return [];
    }

    const allowed = Array.isArray(item!.allowed_packages)
      ? item!.allowed_packages.filter((pattern): pattern is string => typeof pattern === 'string' && pattern !== '')
      : undefined;
    const user = users.get(name);
    return [{
      name,
      url: hideCredentials(typeof item!.url === 'string' ? item!.url : ''),
      enabled: item!.enabled !== false,
      verifySsl: item!.verify_ssl !== false,
      forceAuth: item!.force_auth === true,
      recipesOnly: item!.recipes_only === true,
      ...(allowed ? { allowedPackages: allowed } : {}),
      ...(typeof item!.remote_type === 'string' ? { remoteType: item!.remote_type } : {}),
      ...(user?.user ? { user: user.user } : {}),
      authenticated: user?.authenticated ?? false,
    }];
  });
}

function parseUsers(json: string | undefined): Map<string, { user?: string; authenticated: boolean }> {
  const users = new Map<string, { user?: string; authenticated: boolean }>();
  if (!json || json.trim() === '') {
    return users;
  }

  try {
    const items: unknown = JSON.parse(json);
    for (const item of Array.isArray(items) ? items : []) {
      if (typeof item?.name === 'string' && item.name !== '') {
        users.set(item.name, {
          user: typeof item.user_name === 'string' ? item.user_name : undefined,
          authenticated: item.authenticated === true,
        });
      }
    }
  } catch {
    users.clear();
  }

  return users;
}
