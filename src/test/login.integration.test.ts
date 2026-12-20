import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { ConanCli } from '../core/conanCli';
import { MASK } from '../core/conanLogin';
import { TempDirectory } from './helpers';

// Runs real Conan commands: needs Conan 2 on PATH. Each test uses a throwaway Conan home (through a
// .conanrc) with one remote: a fake server on this machine. No real remote or Conan home is used.
const hasConan = spawnSync('conan', ['--version'], { shell: false }).status === 0;

const USER = 'tester';
// Not a real password: made for each test run.
const PASSWORD = `pw-${randomUUID()}`;

type Respond = (request: http.IncomingMessage) => { status: number; body: string };

/** A local server that answers each request with `respond`. The default answers 401, as a server that needs a log-in does. */
class FakeConanServer {
  requests = 0;
  private constructor(private readonly server: http.Server, readonly url: string) {}

  static async start(respond: Respond = () => ({ status: 401, body: '' })): Promise<FakeConanServer> {
    let fake: FakeConanServer | undefined;
    const server = http.createServer((request, response) => {
      fake!.requests++;
      const { status, body } = respond(request);
      response.writeHead(status, { 'Content-Type': 'text/plain' });
      response.end(body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    fake = new FakeConanServer(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    return fake;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise(resolve => this.server.close(() => resolve()));
  }
}

function basic(user: string, password: string): string {
  return 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
}

/** Accepts USER with `password` at /v2/users/authenticate, as a Conan server does. */
function authenticate(password: string): Respond {
  return request => !request.url?.endsWith('/users/authenticate') ? { status: 404, body: '' }
    : request.headers.authorization === basic(USER, password) ? { status: 200, body: 'fake-token' }
      : { status: 401, body: 'Wrong user or password' };
}

function setUp(dir: TempDirectory, server: FakeConanServer): ConanCli {
  dir.write('.conanrc', `conan_home=${path.join(dir.path, 'home')}\n`);
  dir.write(path.join('home', 'remotes.json'), JSON.stringify({ remotes: [{ name: 'fake-remote', url: server.url, verify_ssl: true }] }));
  return new ConanCli('conan', dir.path);
}

function filesContaining(folder: string, text: string): string[] {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name))
    .filter(file => fs.readFileSync(file, 'utf8').includes(text));
}

async function withServer(respond: Respond | undefined, body: (dir: TempDirectory, server: FakeConanServer, cli: ConanCli) => Promise<void>): Promise<void> {
  const dir = new TempDirectory();
  const server = await FakeConanServer.start(respond);
  try {
    await body(dir, server, setUp(dir, server));
  } finally {
    await server.close();
    dir.dispose();
  }
}

describe('log-in (integration)', { skip: hasConan ? false : 'Conan 2 is not on PATH' }, () => {
  it('gives the password to Conan, and the log-out deletes the token', async () => {
    await withServer(authenticate(PASSWORD), async (dir, _server, cli) => {
      const log: string[] = [];
      const login = await cli.login('fake-remote', USER, PASSWORD, line => log.push(line));
      assert.equal(login.succeeded, true, login.error);
      assert.equal(login.user, USER);
      assert.equal(login.authenticated, true);

      const [remote] = await cli.listRemotes();
      assert.equal(remote.user, USER);
      assert.equal(remote.authenticated, true);
      assert.ok(!log.some(line => line.includes(PASSWORD)));
      assert.deepEqual(filesContaining(path.join(dir.path, 'home'), PASSWORD), []);

      const logout = await cli.logout('fake-remote', line => log.push(line));
      assert.equal(logout.succeeded, true, logout.error);
      assert.equal(logout.authenticated, false);
      assert.equal((await cli.listRemotes())[0].authenticated, false);
    });
  });

  it('reports a wrong password', async () => {
    await withServer(authenticate('another-password'), async (_dir, _server, cli) => {
      const login = await cli.login('fake-remote', USER, PASSWORD);
      assert.equal(login.succeeded, false);
      assert.deepEqual(login.authFailure, { remote: 'fake-remote', problem: 'wrongCredentials' }, login.error);
    });
  });

  it('hides the password if the server sends it back', async () => {
    await withServer(() => ({ status: 500, body: `Internal error for password ${PASSWORD}` }), async (_dir, _server, cli) => {
      const log: string[] = [];
      const login = await cli.login('fake-remote', USER, PASSWORD, line => log.push(line));
      assert.equal(login.succeeded, false);
      assert.ok(login.error?.includes(MASK), login.error);
      assert.ok(!login.error?.includes(PASSWORD));
      assert.ok(log.some(line => line.includes(MASK)));
      assert.ok(!log.some(line => line.includes(PASSWORD)));
    });
  });

  it('rejects an unknown remote before Conan contacts a server', async () => {
    await withServer(undefined, async (_dir, server, cli) => {
      await assert.rejects(cli.login('other', USER, PASSWORD), /no remote 'other'/);
      assert.equal(server.requests, 0);
    });
  });

  it('reports a remote that needs a log-in, and does not wait for a prompt', { timeout: 120_000 }, async () => {
    await withServer(undefined, async (dir, server, cli) => {
      dir.write(path.join('home', 'profiles', 'default'), '[settings]\nos=Linux\narch=x86_64\nbuild_type=Release\n');
      dir.write('conanfile.txt', '[requires]\nauthpkg/0.1\n');
      const log: string[] = [];
      // Without core:non_interactive, Conan would wait for a user name at a prompt that nobody can see.
      const result = await cli.install({ projectDirectory: dir.path, hostProfile: 'default', buildProfile: 'default' }, line => log.push(line));
      assert.notEqual(result.exitCode, 0);
      assert.ok(server.requests > 0, `Conan did not reach the fake server:\n${log.join('\n')}`);
      assert.deepEqual(result.authFailure, { remote: 'fake-remote', problem: 'logInNeeded' }, log.join('\n'));
    });
  });
});
