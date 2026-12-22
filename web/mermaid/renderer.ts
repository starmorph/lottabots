import mermaid from 'mermaid';
import { isDiagramRequest, maximumDiagramLength } from './protocol';
import type { DiagramRequest, DiagramResponse } from './protocol';

declare global {
  interface Window {
    renderMermaid: (value: unknown) => void;
    webkit?: { messageHandlers?: { mermaid?: { postMessage: (value: DiagramResponse) => void } } };
  }
}
const root = document.getElementById('diagram');
if (!root) throw new Error('Missing diagram container');
const container = root;
let current: DiagramRequest | undefined;
let queued: DiagramRequest | undefined;
let rendering = false;
let failed = false;
let complete = false;
let sequence = 0;
function report() {
  if (!current || !complete) return;
  const response: DiagramResponse = {
    type: 'mermaid-result',
    id: current.id,
    failed,
    height: Math.max(40, Math.min(1200, Math.ceil(container.getBoundingClientRect().height + 24))),
  };
  if (window.webkit?.messageHandlers?.mermaid)
    window.webkit.messageHandlers.mermaid.postMessage(response);
  else window.parent.postMessage(response, '*');
}
async function renderPending() {
  if (rendering) return;
  rendering = true;
  while (queued) {
    const request = queued;
    queued = undefined;
    current = request;
    failed = false;
    complete = false;
    container.replaceChildren();
    document.documentElement.style.colorScheme = request.dark ? 'dark' : 'light';
    try {
      if (!request.source.trim() || request.source.length > maximumDiagramLength)
        throw new Error('Diagram size');
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        limits: { maxSourceLength: maximumDiagramLength, maxEdges: 500 },
        theme: request.dark ? 'dark' : 'default',
        // Diagram directives cannot loosen rendering policy or inject custom CSS.
        secure: [
          'secure',
          'securityLevel',
          'startOnLoad',
          'suppressErrorRendering',
          'themeCSS',
          'fontFamily',
        ],
      });
      const result = await mermaid.render(`diagram-${++sequence}`, request.source);
      if (queued) continue;
      container.innerHTML = result.svg;
      // Diagrams are visual only. Do not bind Mermaid's optional link/click handlers.
      container.querySelectorAll('a').forEach((link) => link.replaceWith(...link.childNodes));
    } catch {
      if (queued) continue;
      failed = true;
      container.replaceChildren();
    }
    complete = true;
    report();
  }
  rendering = false;
}
window.renderMermaid = (value: unknown) => {
  if (!isDiagramRequest(value)) return;
  queued = value;
  void renderPending();
};
window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (event.source === window.parent) window.renderMermaid(event.data);
});
new ResizeObserver(report).observe(container);
