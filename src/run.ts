import {existsSync} from 'node:fs';
import {delimiter, dirname, join} from 'node:path';
import * as vscode from 'vscode';
import {findServer} from './server';

type Server = {request: <T>(method: string, params: object) => Promise<T>};
type App = {target: string; file: string; line: number; project: string};

const EXECUTABLE = process.platform === 'win32' ? 'arkitekt.exe' : 'arkitekt';

/** One terminal per app: running it again shows the run that is going. */
const terminals = new Map<string, vscode.Terminal>();

/**
 * Runs the app with `arkitekt run dev` in a terminal: it reloads on save, so the bloks the
 * Orkestrator shows follow the code. The CLI is the one beside arkitekt-lsp, in the app's
 * environment, with that environment first on PATH (tools the app calls live there too), and it
 * connects to `arkitekt.server.url` when one is set, the server the editor's links point to.
 */
export const runDev = async (app: App): Promise<void> => {
  const running = terminals.get(app.target);
  if (running && running.exitStatus === undefined) {
    running.show();
    return;
  }
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(app.file)) ?? vscode.workspace.workspaceFolders?.[0];
  const server = await findServer(folder);
  const cli = server ? join(dirname(server), EXECUTABLE) : undefined;
  if (!cli || !existsSync(cli)) {
    void vscode.window.showWarningMessage("No arkitekt CLI beside arkitekt-lsp: install arkitekt in the app's environment.");
    return;
  }
  const url = vscode.workspace.getConfiguration('arkitekt', folder).get<string>('server.url', '').trim();
  const terminal = vscode.window.createTerminal({
    name: `Arkitekt: ${app.target}`,
    cwd: app.project,
    shellPath: cli,
    shellArgs: ['run', 'dev', ...(url ? ['--url', url] : []), app.target],
    env: {PATH: `${dirname(cli)}${delimiter}${process.env.PATH ?? ''}`},
    iconPath: new vscode.ThemeIcon('play'),
  });
  terminals.set(app.target, terminal);
  terminal.show();
};

type Apps = {apps: App[]; target: string | null};

/** Asked once per check: arkitekt-lsp walks the whole workspace to answer. */
let known: Promise<Apps> | undefined;

/** The apps of the workspace, as arkitekt-lsp reads them (never imported); none while it is not running. */
const appsOf = (server: Server): Promise<Apps> => {
  known ??= server.request<Apps>('arkitekt/apps', {}).then(
    answer => answer,
    () => {
      known = undefined;
      return {apps: [], target: null};
    },
  );
  return known;
};

/** The app to run from the palette: the one the open file declares, else the chosen one, else asked. */
export const pickApp = async (server: Server): Promise<App | undefined> => {
  const {apps, target} = await appsOf(server);
  const file = vscode.window.activeTextEditor?.document.uri.fsPath;
  const here = apps.filter(app => app.file === file);
  if (here.length === 1) return here[0];
  const chosen = apps.find(app => app.target === target);
  if (chosen && here.length === 0) return chosen;
  const among = here.length ? here : apps;
  if (among.length <= 1) return among[0];
  const picked = await vscode.window.showQuickPick(
    among.map(app => ({label: app.target, description: vscode.workspace.asRelativePath(app.project), app})),
    {title: 'Run which app in dev mode?'},
  );
  return picked?.app;
};

/** A lens above each App a Python file declares, and `Arkitekt: Run App in Dev Mode`. */
export const registerRun = (context: vscode.ExtensionContext, server: Server, changed: vscode.Event<void>): void => {
  context.subscriptions.push(
    changed(() => {
      known = undefined;
    }),
    vscode.window.onDidCloseTerminal(terminal => {
      for (const [target, open] of terminals) if (open === terminal) terminals.delete(target);
    }),
    vscode.languages.registerCodeLensProvider({language: 'python', scheme: 'file'}, {
      onDidChangeCodeLenses: changed,
      provideCodeLenses: async document => {
        const {apps} = await appsOf(server);
        return apps
          .filter(app => app.file === document.uri.fsPath)
          .map(
            app =>
              new vscode.CodeLens(new vscode.Range(app.line, 0, app.line, 0), {
                title: '$(play) Run in Dev Mode',
                tooltip: `arkitekt run dev ${app.target}: reloads on save`,
                command: 'arkitekt.runDev',
                arguments: [app],
              }),
          );
      },
    }),
    vscode.commands.registerCommand('arkitekt.runDev', async (app?: App) => {
      const target = app ?? (await pickApp(server));
      if (!target) {
        void vscode.window.showInformationMessage('No file in this workspace declares an App (or arkitekt-lsp is not running).');
        return;
      }
      await runDev(target);
    }),
  );
};
