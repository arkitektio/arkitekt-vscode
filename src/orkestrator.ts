import * as vscode from 'vscode';
import type {RegionSource} from './bsx';
import type {AskServer} from './page';

type Live = {
  blok?: string;
  kind?: 'panel' | 'implementation';
  app?: string;
  targets?: {agent: string; path: string}[];
  error?: string;
  /** Not connected: connecting would answer it. */
  connect?: boolean;
};

const isBsx = (document: vscode.TextDocument): boolean => document.languageId === 'bsx';

/** Opens `path` (`rekuest/agents/7/panels/41`) in the Orkestrator, which shows it in a tab. */
const openPath = (path: string) => vscode.env.openExternal(vscode.Uri.parse(`orkestrator://${path}`));

const say = async (live: Live) => {
  if (live.connect) {
    const choice = await vscode.window.showInformationMessage(`${live.error} The Orkestrator link comes from the server.`, 'Connect to Server');
    if (choice) await vscode.commands.executeCommand('arkitekt.login');
    return;
  }
  void vscode.window.showInformationMessage(live.error ?? 'This blok could not be found on the server.');
};

/**
 * Opens a blok as the server holds it, on the app's running agent, in the Orkestrator: the same
 * renderer, bound and live. Saving reloads an app run with `arkitekt run dev`, which registers the
 * blok again under its key, and the Orkestrator redraws it. An action, or its blok, opens its implementation.
 */
export const openInOrkestrator = async (ask: AskServer, uri: vscode.Uri, line: number, action?: string): Promise<void> => {
  let live: Live;
  try {
    live = await ask<Live>('arkitekt/live', {textDocument: {uri: uri.toString()}, line, ...(action ? {interface: action} : {})});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showWarningMessage(
      /method not found|unhandled method/i.test(message) ? 'This needs a newer arkitekt-lsp: update it in the app\'s environment.' : message,
    );
    return;
  }
  if (live.error) return say(live);
  const targets = live.targets ?? [];
  if (targets.length === 0) {
    const what = live.kind === 'implementation' ? 'this action' : `the blok ${live.blok ?? ''}`.trimEnd();
    void vscode.window.showInformationMessage(
      `No running agent of ${live.app ?? 'the app'} has ${what} on the server. Start it with \`arkitekt run dev\`, and save to register a change.`,
    );
    return;
  }
  if (targets.length === 1) {
    await openPath(targets[0].path);
    return;
  }
  const picked = await vscode.window.showQuickPick(
    targets.map(target => ({label: target.agent, description: target.path, target})),
    {placeHolder: `${targets.length} agents of ${live.app ?? 'the app'} are running: open which one?`},
  );
  if (picked) await openPath(picked.target.path);
};

/** A lens above each blok of a Python document, and at the top of a `.bsx` file. */
export const registerOrkestrator = (
  context: vscode.ExtensionContext,
  regions: RegionSource,
  regionsChanged: vscode.Event<void>,
  ask: AskServer,
): void => {
  const lensOf = (document: vscode.TextDocument, line: number) =>
    new vscode.CodeLens(new vscode.Range(line, 0, line, 0), {
      title: '$(link-external) Open in Orkestrator',
      tooltip: "Open this blok as the app's running agent has it (the Orkestrator must use the same server)",
      command: 'arkitekt.openInOrkestrator',
      arguments: [document.uri, line],
    });

  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider([{language: 'bsx'}, {language: 'python', scheme: 'file'}], {
      onDidChangeCodeLenses: regionsChanged,
      provideCodeLenses: async document =>
        isBsx(document) ? [lensOf(document, 0)] : (await regions(document)).map(region => lensOf(document, region.start.line)),
    }),
    // From a lens: the blok, or (from arkitekt-lsp, with a uri string) an action by interface. From the
    // palette: the blok the cursor is in or nearest to.
    vscode.commands.registerCommand('arkitekt.openInOrkestrator', async (uri?: vscode.Uri | string, line?: number, action?: string | null) => {
      const editor = vscode.window.activeTextEditor;
      const target = typeof uri === 'string' ? vscode.Uri.parse(uri) : (uri ?? editor?.document.uri);
      if (!target) {
        void vscode.window.showInformationMessage('Open a .bsx file, or a Python file with a blok, to open it in the Orkestrator.');
        return;
      }
      await openInOrkestrator(ask, target, line ?? editor?.selection.active.line ?? 0, action ?? undefined);
    }),
  );
};
