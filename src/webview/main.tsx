import * as React from 'react';
import {createRoot} from 'react-dom/client';
import {configureBlokPlatform, declareBlokUi} from '@arkitektio/bsx/runtime';
import {configurePortHost} from '@arkitektio/bsx/ports/host';
import {hostedStructure} from '@arkitektio/bsx/ports/structure/index';
import {threeScene} from '@arkitektio/bsx/scene';
import {shadcnExtras, shadcnHtml, shadcnLogo, shadcnUi} from '@arkitektio/bsx/shadcn';
import {ActionPage, useTask} from './action';
import {listen, send, serviceQuery} from './bridge';
import type {ShowAction} from './protocol';

const NAME = 'vscode-actions';

/** The global catalogs. structure@1 asks a server through the port host; a service's own module is not here. */
const catalog = declareBlokUi({
  name: NAME,
  description: 'Action forms in VS Code',
  implements: [shadcnUi, shadcnHtml, shadcnLogo, shadcnExtras, threeScene, hostedStructure],
}).catalog;

/** VS Code marks the theme on `body`, and changes it there while the page is open. */
const isDark = (): boolean => !document.body.classList.contains('vscode-light') && !document.body.classList.contains('vscode-high-contrast-light');

const syncTheme = () => document.documentElement.classList.toggle('dark', isDark());

const subscribeTheme = (changed: () => void): (() => void) => {
  const observer = new MutationObserver(() => {
    syncTheme();
    changed();
  });
  observer.observe(document.body, {attributes: true, attributeFilter: ['class']});
  return () => observer.disconnect();
};

const useColorScheme = (): 'light' | 'dark' =>
  React.useSyncExternalStore(subscribeTheme, () => (isDark() ? 'dark' : 'light'));

const say = (message: string, options?: {description?: string}) => {
  console.info(options?.description ? `${message}: ${options.description}` : message);
};

configureBlokPlatform({
  catalog,
  useColorScheme,
  dracoDecoderPath: document.getElementById('root')?.dataset.draco ?? '',
  toast: Object.assign(say, {success: say, info: say, warning: say, error: say}),
});

// A picker's query goes where a declared read does; everything else keeps the package's default.
configurePortHost({
  useServiceQuery: service => (document, variables) => {
    if (!service) return Promise.reject(new Error('No service named to run the query on.'));
    return serviceQuery(service, document, variables);
  },
});

const App = () => {
  const [shown, setShown] = React.useState<ShowAction | null>(null);
  const [task, tell] = useTask();
  React.useEffect(() => {
    const stop = listen(message => {
      if (message.type === 'called' || message.type === 'task') {
        tell(message);
        return;
      }
      // Another action is another form: what the last one's task said does not belong to it.
      if (message.type === 'action') tell({type: 'reset'});
      setShown(message);
    });
    send({type: 'ready'});
    return stop;
  }, [tell]);
  if (!shown) return null;
  return <ActionPage key={shown.hash} shown={shown} task={task} />;
};

syncTheme();
const element = document.getElementById('root');
if (element) createRoot(element).render(<App />);
