import {existsSync} from 'node:fs';
import {delimiter, dirname, join} from 'node:path';
import * as vscode from 'vscode';
import {findServer} from './server';

type Server = {request: <T>(method: string, params: object) => Promise<T>};
type App = {target: string; file: string; line: number; project: string};

const PYTHON = process.platform === 'win32' ? 'python.exe' : 'python';

/** One terminal per app: running it again shows the run that is going. */
const terminals = new Map<string, vscode.Terminal>();

/** A run started, stopped or ended: the lenses say Run or Stop. */
const runsChanged = new vscode.EventEmitter<void>();

const isRunning = (target: string): boolean => terminals.get(target)?.exitStatus === undefined && terminals.has(target);

/** VS Code says nothing when a terminal's process exits on its own: look while any run is open. */
let watching: ReturnType<typeof setInterval> | undefined;
const watchExits = () => {
  if (watching) return;
  let before = new Set([...terminals.keys()].filter(isRunning));
  watching = setInterval(() => {
    const now = new Set([...terminals.keys()].filter(isRunning));
    if (now.size !== before.size || [...now].some(target => !before.has(target))) runsChanged.fire();
    before = now;
    if (terminals.size === 0) {
      clearInterval(watching);
      watching = undefined;
    }
  }, 1000);
};

/** Stops the app's dev run as Ctrl+C would, which lets it leave the server; closes its terminal if it lingers. */
export const stopDev = async (target: string): Promise<void> => {
  const terminal = terminals.get(target);
  if (!terminal) return;
  if (terminal.exitStatus === undefined) {
    terminal.sendText('\x03', false);
    for (let waited = 0; waited < 8000 && terminal.exitStatus === undefined; waited += 250) {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  terminal.dispose();
};

/**
 * Runs the app with `arkitekt run dev` in a terminal: it reloads on save, so the bloks the
 * Orkestrator shows follow the code. It runs as the check does (`python -m arkitekt.cli.main`
 * from the project, with the Python beside arkitekt-lsp), so both use the same arkitekt, with
 * that environment first on PATH (tools the app calls live there too). It connects to
 * `arkitekt.server.url` when one is set, the server the editor's links point to.
 */
export const runDev = async (app: App): Promise<void> => {
  const running = terminals.get(app.target);
  if (running && running.exitStatus === undefined) {
    running.show();
    return;
  }
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(app.file)) ?? vscode.workspace.workspaceFolders?.[0];
  const server = await findServer(folder);
  const python = server ? join(dirname(server), PYTHON) : undefined;
  if (!python || !existsSync(python)) {
    void vscode.window.showWarningMessage("No Python beside arkitekt-lsp: install arkitekt-lsp in the app's environment.");
    return;
  }
  const url = vscode.workspace.getConfiguration('arkitekt', folder).get<string>('server.url', '').trim();
  const terminal = vscode.window.createTerminal({
    name: `Arkitekt: ${app.target}`,
    cwd: app.project,
    shellPath: python,
    shellArgs: ['-m', 'arkitekt.cli.main', 'run', 'dev', ...(url ? ['--url', url] : []), app.target],
    env: {PATH: `${dirname(python)}${delimiter}${process.env.PATH ?? ''}`},
    iconPath: new vscode.ThemeIcon('play'),
  });
  terminals.set(app.target, terminal);
  terminal.show();
  runsChanged.fire();
  watchExits();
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

const lensesOf = (app: App): vscode.CodeLens[] => {
  const at = new vscode.Range(app.line, 0, app.line, 0);
  if (!isRunning(app.target)) {
    return [
      new vscode.CodeLens(at, {
        title: '$(play) Run in Dev Mode',
        tooltip: `arkitekt run dev ${app.target}: reloads on save`,
        command: 'arkitekt.runDev',
        arguments: [app],
      }),
    ];
  }
  return [
    new vscode.CodeLens(at, {title: '$(debug-stop) Stop Dev Run', tooltip: 'Stop it as Ctrl+C would', command: 'arkitekt.stopDev', arguments: [app]}),
    new vscode.CodeLens(at, {title: '$(terminal) Show', tooltip: 'Show its terminal', command: 'arkitekt.runDev', arguments: [app]}),
  ];
};

/** A lens above each App a Python file declares, and `Arkitekt: Run App in Dev Mode` / `Stop Dev Run`. */
export const registerRun = (context: vscode.ExtensionContext, server: Server, changed: vscode.Event<void>): void => {
  context.subscriptions.push(
    runsChanged,
    changed(() => {
      known = undefined;
      runsChanged.fire();
    }),
    vscode.window.onDidCloseTerminal(terminal => {
      for (const [target, open] of terminals) if (open === terminal) terminals.delete(target);
      runsChanged.fire();
    }),
    vscode.languages.registerCodeLensProvider({language: 'python', scheme: 'file'}, {
      onDidChangeCodeLenses: runsChanged.event,
      provideCodeLenses: async document => {
        const {apps} = await appsOf(server);
        return apps.filter(app => app.file === document.uri.fsPath).flatMap(lensesOf);
      },
    }),
    vscode.commands.registerCommand('arkitekt.stopDev', async (app?: App) => {
      const running = [...terminals.keys()].filter(isRunning);
      const target =
        app?.target ??
        (running.length <= 1 ? running[0] : (await vscode.window.showQuickPick(running, {title: 'Stop which dev run?'})));
      if (!target) {
        void vscode.window.showInformationMessage('No app is running in dev mode.');
        return;
      }
      await stopDev(target);
    }),
    {dispose: () => watching && clearInterval(watching)},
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
