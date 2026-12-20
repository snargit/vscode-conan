import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AuthFailureDetector, describeAuthFailure, nonInteractive, NON_INTERACTIVE_CONF } from '../core/conanAuth';
import {
  credentialFiles,
  loginArguments,
  logoutArguments,
  MASK,
  otherMatches,
  parseLoginResult,
  passwordVariable,
  redact,
  remotePattern,
} from '../core/conanLogin';
import { hideCredentials, HIDDEN, isUnencrypted, parseRemotes } from '../core/conanRemote';
import { authFailedHint, authFailedHints, installHints, InstallFacts, loggedInHint, logInCancelledHint, noSuchRemoteMessage } from '../core/hints';
import { environment, runProcess } from '../core/process';
import { TempDirectory } from './helpers';

describe('nonInteractive', () => {
  it('adds core:non_interactive to every command', () => {
    assert.deepEqual(nonInteractive(['profile', 'list', '--format=json']), ['profile', 'list', '--format=json', '-cc', NON_INTERACTIVE_CONF]);
  });

  it('leaves conan --version alone, which takes no -cc', () => {
    assert.deepEqual(nonInteractive(['--version']), ['--version']);
    assert.deepEqual(nonInteractive([]), []);
  });
});

function detect(...lines: string[]) {
  const detector = new AuthFailureDetector();
  lines.forEach(line => detector.add(line));
  return detector.result;
}

describe('AuthFailureDetector', () => {
  it('finds a remote that needs a log-in', () => {
    assert.deepEqual(detect('ERROR: Conan interactive mode disabled. [Remote: corp]'), { remote: 'corp', problem: 'logInNeeded' });
  });

  it('finds rejected credentials', () => {
    assert.deepEqual(detect("ERROR: Authentication error in remote 'corp'"), { remote: 'corp', problem: 'wrongCredentials' });
    assert.deepEqual(detect('ERROR: Wrong user or password. [Remote: corp]'), { remote: 'corp', problem: 'wrongCredentials' });
  });

  it('finds a user without permission', () => {
    assert.deepEqual(detect("ERROR: Permission denied for user: 'alice': 403 Forbidden. [Remote: corp]"),
      { remote: 'corp', problem: 'permissionDenied', user: 'alice' });
    assert.deepEqual(detect("ERROR: Permission denied for user: '' [Remote: corp]"), { remote: 'corp', problem: 'permissionDenied' });
  });

  it('takes the remote from an earlier line when the error has none', () => {
    assert.deepEqual(detect("Remote 'corp' needs authentication, obtaining credentials", 'ERROR: Conan interactive mode disabled'),
      { remote: 'corp', problem: 'logInNeeded' });
  });

  it('ignores escapes, and finds nothing in a log without a failure', () => {
    assert.deepEqual(detect('\u001b[31mERROR: Conan interactive mode disabled. [Remote: corp]\u001b[0m'), { remote: 'corp', problem: 'logInNeeded' });
    assert.equal(detect("Remote 'corp' needs authentication, obtaining credentials", 'Installing packages'), undefined);
    assert.equal(detect('ERROR: Package not found'), undefined);
  });

  it('describes each problem', () => {
    assert.equal(describeAuthFailure({ remote: 'corp', problem: 'logInNeeded' }), "log-in needed for remote 'corp'");
    assert.equal(describeAuthFailure({ remote: 'corp', problem: 'wrongCredentials' }), "remote 'corp' rejected the credentials");
    assert.equal(describeAuthFailure({ remote: 'corp', problem: 'permissionDenied', user: 'alice' }), "user 'alice' has no permission on remote 'corp'");
  });
});

describe('log-in helpers', () => {
  it('give the password only through an environment variable', () => {
    assert.equal(passwordVariable('my-corp'), 'CONAN_PASSWORD_MY_CORP');
    assert.throws(() => passwordVariable(''));
    assert.throws(() => passwordVariable('a=b'));
    const args = loginArguments('corp', 'alice');
    assert.deepEqual(args, ['remote', 'login', '-cc', NON_INTERACTIVE_CONF, '--format=json', '--', 'corp', 'alice']);
    assert.deepEqual(logoutArguments('-corp'), ['remote', 'logout', '-cc', NON_INTERACTIVE_CONF, '--format=json', '--', '-corp']);
  });

  it('match only the remote, with its pattern characters in brackets', () => {
    assert.equal(remotePattern('corp*[1]?'), 'corp[*][[]1][?]');
    assert.deepEqual(otherMatches(['corp', 'CORP', 'other'], 'corp', 'win32'), ['CORP']);
    assert.deepEqual(otherMatches(['a/b', 'a\\b'], 'a/b', 'win32'), ['a\\b']);
    assert.deepEqual(otherMatches(['corp', 'CORP'], 'corp', 'linux'), []);
  });

  it('mask the password', () => {
    assert.equal(redact('token s3cret and s3cret', 's3cret'), `token ${MASK} and ${MASK}`);
    assert.equal(redact('no secret', undefined), 'no secret');
  });

  it("read Conan's log-in result", () => {
    const json = JSON.stringify([{ previous_info: { name: 'corp', user_name: null, authenticated: false }, info: { name: 'corp', user_name: 'alice', authenticated: true } }]);
    assert.deepEqual(parseLoginResult(json, 'corp'), { user: 'alice', authenticated: true });
    assert.deepEqual(parseLoginResult(json, 'other'), { authenticated: false });
    assert.deepEqual(parseLoginResult('not json', 'corp'), { authenticated: false });
  });

  it('find the files that give Conan credentials first', () => {
    const home = new TempDirectory();
    try {
      assert.deepEqual(credentialFiles(home.path), []);
      fs.writeFileSync(path.join(home.path, 'credentials.json'), '{}');
      assert.deepEqual(credentialFiles(home.path), [path.join(home.path, 'credentials.json')]);
    } finally {
      home.dispose();
    }
  });
});

describe('parseRemotes', () => {
  const remotes = JSON.stringify([
    { name: 'conancenter', url: 'https://center2.conan.io', verify_ssl: true, enabled: true },
    { name: 'corp', url: 'http://alice:s3cret@conan.example.com', verify_ssl: false, enabled: false, force_auth: true, allowed_packages: ['corp/*'] },
  ]);

  it('joins the remotes and their users, and hides credentials in URLs', () => {
    const users = JSON.stringify([{ name: 'corp', user_name: 'alice', authenticated: true }]);
    const [center, corp] = parseRemotes(remotes, users);
    assert.deepEqual(center, { name: 'conancenter', url: 'https://center2.conan.io', enabled: true, verifySsl: true, forceAuth: false, recipesOnly: false, authenticated: false });
    assert.equal(corp.url, `http://${HIDDEN}@conan.example.com`);
    assert.equal(corp.user, 'alice');
    assert.equal(corp.authenticated, true);
    assert.equal(corp.enabled, false);
    assert.equal(corp.forceAuth, true);
    assert.deepEqual(corp.allowedPackages, ['corp/*']);
    assert.equal(isUnencrypted(corp), true);
    assert.equal(isUnencrypted(center), false);
  });

  it('gives no users when the user list is not understood, and rejects a remote list that is not', () => {
    assert.equal(parseRemotes(remotes, 'not json')[1].user, undefined);
    assert.throws(() => parseRemotes('{}'), /not in the expected format/);
  });

  it('hides a token in a URL', () => {
    assert.equal(hideCredentials('https://tok@host/path https://host2'), `https://${HIDDEN}@host/path https://host2`);
  });
});

describe('the environment of a process', () => {
  it('replaces a variable in another case on Windows only', () => {
    const name = 'VSCODE_CONAN_TEST_VARIABLE';
    process.env[name.toLowerCase()] = 'old';
    try {
      const windows = environment({ [name]: 'new' }, 'win32');
      assert.equal(windows[name], 'new');
      assert.equal(windows[name.toLowerCase()], undefined);
      const linux = environment({ [name]: 'new' }, 'linux');
      assert.equal(linux[name.toLowerCase()], 'old');
    } finally {
      delete process.env[name.toLowerCase()];
    }
  });

  it('gives a variable to the child process only', async () => {
    const name = 'CONAN_PASSWORD_VSCODE_CONAN_TEST';
    const result = await runProcess(process.execPath, ['-e', `process.stdout.write(process.env.${name} ?? '')`], { env: { [name]: 'only-the-child' } });
    assert.equal(result.stdout, 'only-the-child');
    assert.equal(process.env[name], undefined);
  });

  it('gives the child no input', async () => {
    const result = await runProcess(process.execPath, ['-e', "process.stdin.on('data', () => {}).on('end', () => process.stdout.write('end'))"]);
    assert.equal(result.stdout, 'end');
  });
});

describe('log-in hints', () => {
  it('tell the caller to open the prompt, and never to ask for a password', () => {
    const hint = authFailedHint({ remote: 'corp', problem: 'logInNeeded' }, 'tool');
    assert.match(hint, /Remote 'corp' needs a log-in/);
    assert.match(hint, /Run conan_logIn with remote "corp"/);
    assert.match(hint, /Do not ask the user for a password or token, and do not run 'conan remote login' yourself/);
    assert.match(hint, /Then run conan_installDependencies again/);
    assert.match(authFailedHint({ remote: 'corp', problem: 'wrongCredentials' }, 'script'), /the script's logIn --remote corp/);
    assert.match(authFailedHint({ remote: 'corp', problem: 'permissionDenied', user: 'alice' }, 'command'),
      /denied permission to user 'alice'.*the conan\.logIn command with \{ remote: "corp" \}/);
  });

  it('give one hint for each remote and problem', () => {
    const failure = { remote: 'corp', problem: 'logInNeeded' } as const;
    assert.equal(authFailedHints([failure, failure, { remote: 'other', problem: 'logInNeeded' }], 'tool').length, 2);
  });

  it('come with the install report of a profile that a remote stopped', () => {
    const facts: InstallFacts = {
      kind: 'conanfile',
      hasRootConanfile: true,
      usesCmakeLayout: true,
      minimumWorkspaceConanVersion: '2.35.0',
      outcome: 'partiallyFailed',
      profiles: [
        { profile: 'default', succeeded: false, hasPresets: false, authFailure: { remote: 'corp', problem: 'logInNeeded' } },
        { profile: 'debug', succeeded: false, hasPresets: false, authFailure: { remote: 'corp', problem: 'logInNeeded' } },
      ],
      configurePresets: [],
    };
    const hints = installHints(facts, 'tool')!;
    assert.equal(hints.filter(hint => /conan_logIn/.test(hint)).length, 1);
  });

  it('report the outcome of a log-in', () => {
    assert.match(loggedInHint('corp', 'tool'), /logged in to remote 'corp'\. Run conan_installDependencies again/);
    assert.match(logInCancelledHint('corp', 'script'), /run the script's logIn --remote corp again only if they agree/);
    assert.equal(noSuchRemoteMessage('x', ['a', 'b']), "Conan has no remote 'x'. The remotes are: a, b.");
  });
});
