import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, ZoomIn, ZoomOut } from 'lucide-react';
import { Modal } from './ui';
import { isDiagramResponse } from '../mermaid/protocol';
import './mermaid-diagram.css';

export function MermaidDiagram({ source }: { source: string }) {
  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);
  return (
    <>
      <div className="mermaid-diagram">
        <div className="mermaid-toolbar">
          <span>Mermaid diagram</span>
          <div className="mermaid-controls">
            <button
              type="button"
              aria-expanded={showSource}
              onClick={() => setShowSource(!showSource)}
            >
              {showSource ? 'Hide source' : 'View source'}
            </button>
            <button
              type="button"
              onClick={() => {
                setZoom(1);
                setExpanded(true);
              }}
              aria-label="Expand diagram"
            >
              <Maximize2 size={16} aria-hidden="true" /> Expand
            </button>
          </div>
        </div>
        <MermaidFrame source={source} showSource={showSource} />
      </div>
      {expanded &&
        createPortal(
          <Modal
            title="Mermaid diagram"
            className="mermaid-preview-modal"
            onClose={() => setExpanded(false)}
          >
            <div className="mermaid-preview-controls" aria-label="Diagram zoom">
              <button
                type="button"
                aria-label="Zoom out"
                disabled={zoom <= 0.5}
                onClick={() => setZoom((value) => Math.max(0.5, value - 0.25))}
              >
                <ZoomOut size={18} aria-hidden="true" />
              </button>
              <output aria-live="polite">{Math.round(zoom * 100)}%</output>
              <button
                type="button"
                aria-label="Zoom in"
                disabled={zoom >= 4}
                onClick={() => setZoom((value) => Math.min(4, value + 0.25))}
              >
                <ZoomIn size={18} aria-hidden="true" />
              </button>
              <button type="button" onClick={() => setZoom(1)}>
                Fit diagram
              </button>
              <span>Scroll to explore when zoomed in.</span>
            </div>
            <div className="mermaid-preview-viewport" tabIndex={0} aria-label="Diagram canvas">
              <MermaidFrame source={source} zoom={zoom} />
            </div>
          </Modal>,
          document.body,
        )}
    </>
  );
}

function MermaidFrame({
  source,
  showSource = false,
  zoom = 1,
}: {
  source: string;
  showSource?: boolean;
  zoom?: number;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(160);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const send = useRef<() => void>(() => {});
  useEffect(() => {
    let id = '';
    let timer: ReturnType<typeof setTimeout>;
    const render = () => {
      id = crypto.randomUUID();
      setStatus('loading');
      clearTimeout(timer);
      timer = setTimeout(() => setStatus('failed'), 15_000);
      frame.current?.contentWindow?.postMessage(
        {
          type: 'render-mermaid',
          id,
          source,
          dark: document.documentElement.classList.contains('dark'),
        },
        '*',
      );
    };
    send.current = render;
    const receive = (event: MessageEvent<unknown>) => {
      if (
        event.source !== frame.current?.contentWindow ||
        !isDiagramResponse(event.data) ||
        event.data.id !== id
      )
        return;
      clearTimeout(timer);
      setHeight(event.data.height);
      setStatus(event.data.failed ? 'failed' : 'ready');
    };
    window.addEventListener('message', receive);
    const observer = new MutationObserver(render);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    // Coalesce partial fenced blocks during streamed replies.
    const debounce = setTimeout(render, 180);
    return () => {
      clearTimeout(debounce);
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener('message', receive);
      send.current = () => {};
    };
  }, [source]);
  return (
    <div className="mermaid-frame">
      {status === 'loading' && <p role="status">Rendering diagram…</p>}
      {status === 'failed' && (
        <p role="status">Couldn’t render this diagram. The source is shown below.</p>
      )}
      <div
        className="mermaid-canvas"
        style={{
          width: `${zoom * 100}%`,
          height: status === 'failed' ? 0 : height * zoom,
          overflow: status === 'failed' ? 'hidden' : undefined,
        }}
      >
        <iframe
          ref={frame}
          title="Mermaid diagram"
          src="/mermaid/index.html"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          onLoad={() => send.current()}
          onError={() => setStatus('failed')}
          style={{
            height,
            width: `${100 / zoom}%`,
            transform: `scale(${zoom})`,
            // Streaming can recover from a parse error before React commits loading.
            // Keep SVG text measurable while the failed result is hidden.
            visibility: status === 'failed' ? 'hidden' : 'visible',
            display: 'block',
          }}
        />
      </div>
      {(showSource || status === 'failed') && (
        <pre>
          <code>{source}</code>
        </pre>
      )}
    </div>
  );
}
