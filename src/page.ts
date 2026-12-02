import {randomBytes} from 'node:crypto';
import * as vscode from 'vscode';
import type {Query} from './webview/protocol';

/** A request to arkitekt-lsp; rejects while it is not running. */
export type AskServer = <T>(method: string, params: object) => Promise<T>;

/** Runs a page's read through the language server, which alone holds a session, and hands it the answer. */
export const answerQuery = async (webview: vscode.Webview, query: Query, ask: AskServer): Promise<void> => {
  const answer = (fields: {data?: Record<string, unknown>; error?: string}) => webview.postMessage({type: 'answer', id: query.id, ...fields});
  try {
    const {service, document, variables} = query;
    await answer(await ask<{data?: Record<string, unknown>; error?: string}>('arkitekt/query', {service, document, variablesJson: JSON.stringify(variables)}));
  } catch (error) {
    await answer({error: error instanceof Error ? error.message : String(error)});
  }
};

/** The page the action panel shows; what it draws is what it is told next. */
export const pageHtml = (webview: vscode.Webview, dist: vscode.Uri): string => {
  const nonce = randomBytes(16).toString('base64');
  const source = webview.cspSource;
  const uri = (...path: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(dist, ...path)).toString();
  // Styles are inline because a blok's classes are compiled in the page; a scene decodes models with wasm in a worker.
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'wasm-unsafe-eval' ${source}`,
    `style-src 'unsafe-inline' ${source}`,
    `img-src ${source} data: blob:`,
    `font-src ${source} data:`,
    `connect-src ${source} data: blob:`,
    'worker-src blob:',
  ].join('; ');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="stylesheet" href="${uri('webview.css')}" />
  </head>
  <body>
    <div id="root" data-draco="${uri('draco')}/"></div>
    <script nonce="${nonce}" src="${uri('webview.js')}"></script>
  </body>
</html>`;
};
