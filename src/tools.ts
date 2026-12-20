import * as vscode from 'vscode';
import { ConanController, describeError } from './controller';

interface FolderInput {
  /** Workspace folder path or name. Optional when only one Conan CMake project is open. */
  folder?: string;
}

interface SelectProfilesInput extends FolderInput {
  hostProfiles: string[];
  buildProfile?: string;
}

interface InstallInput extends FolderInput {
  force?: boolean;
}

interface BuildWorkspaceInput extends FolderInput {
  preset?: string;
}

interface LogInInput extends FolderInput {
  remote: string;
}

/**
 * Language model tools, so agents (e.g. Copilot agent mode) can drive the same workflow as the
 * commands. The tools with side effects ask the user to confirm first. Names and input schemas
 * must match `contributes.languageModelTools` in package.json.
 */
export function registerTools(controller: ConanController): vscode.Disposable[] {
  return [
    vscode.lm.registerTool<FolderInput>('conan_getStatus', {
      invoke: options => run(() => controller.getStatus(controller.resolveFolder(options.input.folder), 'tool')),
    }),

    vscode.lm.registerTool<FolderInput>('conan_listProfiles', {
      invoke: (_options, token) => run(async () => ({ profiles: await controller.listProfiles(undefined, abortSignal(token)) })),
    }),

    vscode.lm.registerTool<SelectProfilesInput>('conan_selectProfiles', {
      prepareInvocation: options => {
        const { hostProfiles, buildProfile } = options.input;
        const build = buildProfile ? `\`${buildProfile}\`` : 'the current build profile';
        return {
          invocationMessage: 'Selecting Conan profiles',
          confirmationMessages: {
            title: 'Select Conan profiles?',
            message: new vscode.MarkdownString(
              `Install dependencies for host profile(s) ${hostProfiles.map(p => `\`${p}\``).join(', ')} with ${build}`
              + `${options.input.folder ? ` in \`${options.input.folder}\`` : ''}.\n\n`
              + 'The first time, this also sets `cmake.configureOnOpen` and `cmake.useCMakePresets` in the '
              + "folder's `.vscode/settings.json` so CMake Tools waits for Conan. Nothing is installed yet."),
          },
        };
      },
      invoke: options => run(() => controller.setProfiles(
        controller.resolveFolder(options.input.folder), options.input.hostProfiles, options.input.buildProfile, 'tool')),
    }),

    vscode.lm.registerTool<InstallInput>('conan_installDependencies', {
      prepareInvocation: options => ({
        invocationMessage: 'Installing Conan dependencies',
        confirmationMessages: {
          title: 'Install Conan dependencies?',
          message: new vscode.MarkdownString(
            `Run \`conan install\` for each selected profile${options.input.folder ? ` in \`${options.input.folder}\`` : ''}, `
            + 'then configure with CMake Tools. Packages missing from the Conan cache are built from source, which can take a while.'
            + (options.input.force ? '' : ' Skipped if nothing has changed since the last install.')),
        },
      }),
      invoke: (options, token) => run(() =>
        controller.install(controller.resolveFolder(options.input.folder), options.input.force ?? false, token, 'tool')),
    }),

    vscode.lm.registerTool<BuildWorkspaceInput>('conan_buildWorkspace', {
      prepareInvocation: options => ({
        invocationMessage: 'Building the Conan workspace',
        confirmationMessages: {
          title: 'Build the Conan workspace?',
          message: new vscode.MarkdownString(
            `Configure (where needed) and build each package of the workspace${options.input.folder ? ` in \`${options.input.folder}\`` : ''} `
            + 'through CMake Tools, dependencies first, with '
            + (options.input.preset ? `the \`${options.input.preset}\` configure preset.` : 'the configure preset selected in CMake Tools.')
            + ' Stops at the first package that fails.'),
        },
      }),
      invoke: (options, token) => run(() =>
        controller.buildWorkspace(controller.resolveFolder(options.input.folder), options.input.preset, token, 'tool')),
    }),

    // The tool has no password input, and the result has no password: the user types it into VS Code.
    vscode.lm.registerTool<LogInInput>('conan_logIn', {
      prepareInvocation: options => ({
        invocationMessage: `Asking the user to log in to the Conan remote ${options.input.remote}`,
        confirmationMessages: {
          title: 'Log in to a Conan remote?',
          message: new vscode.MarkdownString(
            `Open VS Code's log-in prompt for the Conan remote \`${options.input.remote}\`. `
            + 'You type the user name and the password there. Only Conan gets the password: the agent does not.'),
        },
      }),
      invoke: (options, token) => run(async () =>
        controller.logIn(await controller.logInFolder(options.input.folder), options.input.remote, 'tool', token)),
    }),
  ];
}

/** Runs a tool body, returning its result (or failure) as JSON text for the model. */
async function run(body: () => unknown): Promise<vscode.LanguageModelToolResult> {
  let payload: unknown;
  try {
    payload = await body();
  } catch (error) {
    payload = { error: describeError(error) };
  }

  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(payload, null, 2))]);
}

function abortSignal(token: vscode.CancellationToken): AbortSignal {
  const abort = new AbortController();
  token.onCancellationRequested(() => abort.abort());
  return abort.signal;
}
