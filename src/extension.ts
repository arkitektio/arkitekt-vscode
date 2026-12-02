import * as vscode from 'vscode';
import {LanguageClient, State, type LanguageClientOptions, type ServerOptions} from 'vscode-languageclient/node';
import {registerBsx, type Region} from './bsx';
import {Catalogs} from './catalogs';
import {addDependency} from './dependency';
import {chooseApp} from './apps';
import {RekuestLogin, type Challenge, type RekuestStatus} from './login';
import {ActionPanel} from './actions';
import {registerOrkestrator} from './orkestrator';
import {registerRun, pickApp, runDev} from './run';
import type {AskServer} from './page';
import type {TaskUpdate} from './webview/protocol';
import {findServer, serverSettings} from './server';

type WireRegion = Omit<Region, 'start' | 'end'> & {
  start: {line: number; character: number};
  end: {line: number; character: number};
};

type Status = {state: 'checking' | 'ok' | 'failed'; app: string; errors?: number; warnings?: number; message?: string | null};

let client: LanguageClient | undefined;

const askServer: AskServer = async <T>(method: string, params: object) => {
  if (client?.state !== State.Running) throw new Error('arkitekt-lsp is not running.');
  return client.sendRequest<T>(method, params);
};

let actionPanel: ActionPanel | undefined;

let catalogs: Catalogs | undefined;

/** The server came up or finished a check: the blok literals, and what is known of them, may differ. */
const regionsChanged = new vscode.EventEmitter<void>();

const regionCache = new Map<string, {version: number; regions: readonly Region[]}>();

/** The blok literals of a Python document (a `.bsx` file: one), from arkitekt-lsp; none while it is not running. */
const regionsOf = async (document: vscode.TextDocument): Promise<readonly Region[]> => {
  const key = document.uri.toString();
  const cached = regionCache.get(key);
  if (cached && cached.version === document.version) return cached.regions;
  if (!client || client.state !== State.Running) return [];
  try {
    const answer = await client.sendRequest<{regions: WireRegion[]}>('bsx/regions', {textDocument: {uri: key}});
    const regions = answer.regions.map(region => ({
      ...region,
      start: new vscode.Position(region.start.line, region.start.character),
      end: new vscode.Position(region.end.line, region.end.character),
    }));
    regionCache.set(key, {version: document.version, regions});
    return regions;
  } catch {
    return [];
  }
};

const showStatus = (item: vscode.StatusBarItem, status: Status) => {
  const counts = [status.errors ? `$(error) ${status.errors}` : '', status.warnings ? `$(warning) ${status.warnings}` : ''].filter(Boolean).join(' ');
  if (status.state === 'checking') item.text = `$(sync~spin) ${status.app}`;
  else if (status.state === 'ok') item.text = `$(check) ${status.app}${counts ? ` ${counts}` : ''}`;
  else item.text = `$(error) ${status.app}${counts ? ` ${counts}` : ''}`;
  item.tooltip = status.message ?? (status.state === 'checking' ? 'arkitekt check is running' : 'arkitekt check: click to check again, or to choose the app');
  item.show();
};

const start = async (context: vscode.ExtensionContext, output: vscode.OutputChannel, item: vscode.StatusBarItem, login: RekuestLogin) => {
  if (client) return;
  const folder = vscode.workspace.workspaceFolders?.[0];
  const command = await findServer(folder);
  if (!command) {
    item.text = '$(circle-slash) arkitekt-lsp';
    item.tooltip = "No arkitekt-lsp in the app's environment: add it there (uv add --dev arkitekt-lsp), or set arkitekt.lsp.path.";
    item.show();
    return;
  }
  const serverOptions: ServerOptions = {command, args: ['--stdio'], options: {cwd: folder?.uri.fsPath}};
  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      {language: 'python', scheme: 'file'},
      {language: 'bsx', scheme: 'file'},
    ],
    initializationOptions: serverSettings(folder),
    synchronize: {configurationSection: 'arkitekt'},
    outputChannel: output,
  };
  client = new LanguageClient('arkitekt', 'Arkitekt', serverOptions, clientOptions);
  context.subscriptions.push(
    client.onNotification('arkitekt/status', (status: Status) => {
      showStatus(item, status);
      if (status.state !== 'checking') {
        regionCache.clear();
        regionsChanged.fire();
      }
    }),
    client.onNotification('arkitekt/rekuest', (status: RekuestStatus) => login.onStatus(status)),
    client.onNotification('arkitekt/task', (update: Omit<TaskUpdate, 'type'>) => actionPanel?.onTask(update)),
    client.onNotification('arkitekt/rekuest/challenge', (challenge: Challenge) => login.onChallenge(challenge)),
  );
  output.appendLine(`Starting ${command}`);
  login.reset();
  await client.start();
  regionsChanged.fire();
  // The server pulls for us: what the workspace names is loaded as soon as it answers.
  catalogs?.retry();
  void catalogs?.loadConfigured();
};

export const activate = async (context: vscode.ExtensionContext): Promise<void> => {
  const output = vscode.window.createOutputChannel('Arkitekt');
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  item.command = 'arkitekt.chooseApp';
  const rekuest = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 9);
  rekuest.command = 'arkitekt.rekuest.menu';
  const running = () => client?.state === State.Running;
  const login = new RekuestLogin(
    rekuest,
    {
      running,
      notify: async (method, params) => {
        await client?.sendNotification(method, params);
      },
      request: async <T>(method: string, params: object) => client?.sendRequest<T>(method, params) as Promise<T>,
    },
    () => vscode.workspace.workspaceFolders?.[0],
  );
  context.subscriptions.push(output, item, rekuest);

  const loaded = new Catalogs(askServer, output);
  catalogs = loaded;
  registerBsx(context, regionsOf, loaded, running, regionsChanged.event);
  registerOrkestrator(context, regionsOf, regionsChanged.event, askServer);
  const lspServer = {request: async <T>(method: string, params: object) => client?.sendRequest<T>(method, params) as Promise<T>};
  registerRun(context, lspServer, regionsChanged.event);
  actionPanel = new ActionPanel(context.extensionUri, askServer);

  context.subscriptions.push(
    regionsChanged,
    loaded,
    vscode.workspace.onDidChangeConfiguration(event => {
      // The server is told by its own synchronization; here the new ones are loaded for completion.
      if (event.affectsConfiguration('arkitekt.catalogs')) void loaded.loadConfigured();
    }),
    vscode.commands.registerCommand('arkitekt.reloadCatalogs', async () => {
      if (!running()) {
        void vscode.window.showInformationMessage("arkitekt-lsp is not running: it is what pulls a catalog. It needs a trusted workspace and arkitekt-lsp in the app's environment.");
        return;
      }
      const result = await loaded.loadConfigured({refresh: true});
      if (result.loaded.length === 0 && result.failed.length === 0) {
        void vscode.window.showInformationMessage('No catalog is named. Add the address a catalog is published at to the setting arkitekt.catalogs.');
      } else if (result.failed.length > 0) {
        void vscode.window.showWarningMessage(`${result.failed.length} of ${result.loaded.length + result.failed.length} catalogs could not be loaded: ${result.failed.map(([catalog, why]) => `${catalog} (${why})`).join('; ')}`);
      } else {
        void vscode.window.showInformationMessage(`Loaded ${result.loaded.length} ${result.loaded.length === 1 ? 'catalog' : 'catalogs'}.`);
      }
    }),
    actionPanel,
    vscode.commands.registerCommand('arkitekt.runAction', (action?: {hash: string; name?: string}) => {
      if (action) return actionPanel?.open(action.hash, action.name ?? action.hash);
      void vscode.window.showInformationMessage('Use the Run lens above an action. It shows with arkitekt.server.actions on, once connected.');
    }),
    vscode.commands.registerCommand('arkitekt.check', async () => {
      const document = vscode.window.activeTextEditor?.document;
      if (!client || client.state !== State.Running) {
        void vscode.window.showInformationMessage('arkitekt-lsp is not running: checking needs a trusted workspace and arkitekt-lsp in the app\'s environment.');
        return;
      }
      if (!document || document.languageId !== 'python') {
        void vscode.window.showInformationMessage('Open a Python file of the app to check it.');
        return;
      }
      await client.sendNotification('arkitekt/check', {textDocument: {uri: document.uri.toString()}});
    }),
    vscode.commands.registerCommand('arkitekt.chooseApp', async () => {
      if (client?.state !== State.Running) return vscode.commands.executeCommand('arkitekt.check');
      return chooseApp(lspServer, () => vscode.commands.executeCommand('arkitekt.check'), async () => {
        const app = await pickApp(lspServer);
        if (app) await runDev(app);
      });
    }),
    vscode.commands.registerCommand('arkitekt.restart', async () => {
      if (client) {
        login.reset();
        await client.restart();
      } else await start(context, output, item, login);
    }),
    vscode.commands.registerCommand('arkitekt.rekuest.refresh', async () => {
      if (client?.state === State.Running) await client.sendNotification('arkitekt/rekuest/refresh', {});
    }),
    vscode.commands.registerCommand('arkitekt.rekuest.menu', () => login.menu()),
    vscode.commands.registerCommand('arkitekt.addDependency', () =>
      addDependency(
        {request: async <T>(method: string, params: object) => client?.sendRequest<T>(method, params) as Promise<T>},
        () => login.connected,
        () => login.logIn(),
      ),
    ),
    vscode.commands.registerCommand('arkitekt.login', () => login.logIn()),
    vscode.commands.registerCommand('arkitekt.logout', () => login.logOut()),
    vscode.commands.registerCommand('arkitekt.reauth', () => login.reauth()),
    vscode.commands.registerCommand('arkitekt.forgetSessions', () => login.forgetSessions()),
    vscode.commands.registerCommand('arkitekt.showOutput', () => output.show()),
    vscode.workspace.onDidCloseTextDocument(document => regionCache.delete(document.uri.toString())),
  );

  // The server imports the app to check it: only a trusted workspace runs it.
  if (vscode.workspace.isTrusted) await start(context, output, item, login);
  else context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => void start(context, output, item, login)));
};

export const deactivate = async (): Promise<void> => {
  await client?.stop();
  client = undefined;
};
