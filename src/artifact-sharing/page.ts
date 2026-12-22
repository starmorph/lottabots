import { artifactHtmlSandbox, isHtmlArtifact } from '../../shared/artifact-html.ts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { SharedArtifact } from './sharing.ts';

const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character]!,
  );
const styles = `:root{color-scheme:light dark;font-family:system-ui,sans-serif;color:light-dark(#202124,#eee);background:light-dark(#f5f5f4,#181818)}*{box-sizing:border-box}body{margin:0;padding:40px 20px}main{max-width:900px;margin:auto}header{margin-bottom:28px}.brand,small{color:light-dark(#666,#aaa)}.brand{font-size:13px;letter-spacing:.08em;text-transform:uppercase}h1{font-size:clamp(24px,5vw,38px);overflow-wrap:anywhere;margin:16px 0 10px}p{line-height:1.6}.actions{display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-top:20px}.download{display:inline-block;background:light-dark(#202124,#eee);color:light-dark(#fff,#181818);padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600}article{padding:clamp(18px,4vw,40px);background:light-dark(#fff,#222);border:1px solid light-dark(#ddd,#444);border-radius:12px;overflow-wrap:anywhere;line-height:1.65}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}code{font-size:.9em}table{display:block;overflow-x:auto;border-collapse:collapse}td,th{padding:8px 12px;border:1px solid #888}img{display:block;max-width:100%;max-height:80vh;margin:auto;object-fit:contain}a{color:inherit}blockquote{margin-left:0;padding-left:20px;border-left:3px solid #888}footer{margin-top:24px;font-size:13px;color:light-dark(#666,#aaa)}`;
export function artifactPage(artifact: SharedArtifact, path: string): string {
  const file = `${path}/file`;
  const source = artifact.previewText ?? artifact.content.toString('utf8');
  const text = source.slice(0, 60000);
  let preview: string;
  if (isHtmlArtifact(artifact)) {
    preview = `<iframe sandbox="${artifactHtmlSandbox}" referrerpolicy="no-referrer" title="${escape(artifact.name)} preview" src="${escape(path)}/preview" style="display:block;width:100%;height:80vh;border:0;background:white"></iframe>`;
  } else if (artifact.mime === 'text/markdown' || artifact.previewText !== undefined) {
    preview = renderToStaticMarkup(
      createElement(ReactMarkdown, {
        children: text,
        remarkPlugins: [remarkGfm],
        skipHtml: true,
        components: {
          img: ({ alt }) => createElement('span', {}, alt || ''),
          a: ({ href, children }) =>
            createElement(
              'a',
              {
                href: href && /^https?:\/\//i.test(href) ? href : undefined,
                rel: 'noreferrer noopener',
              },
              children,
            ),
        },
      }),
    );
  } else if (artifact.mime.startsWith('text/') || artifact.mime === 'application/json') {
    preview = `<pre>${escape(text)}</pre>`;
  } else if (['image/png', 'image/jpeg'].includes(artifact.mime)) {
    preview = `<img src="${escape(path)}/preview" alt="${escape(artifact.name)}">`;
  } else {
    preview =
      '<p>This file is ready to download. Open the downloaded file to view its contents.</p>';
  }
  if (artifact.previewText !== undefined)
    preview =
      '<p><em>Content preview. Download the original file for its formatting.</em></p>' + preview;
  if (
    !isHtmlArtifact(artifact) &&
    source.length > text.length &&
    (artifact.mime.startsWith('text/') || artifact.mime === 'application/json')
  )
    preview += '<p><em>Preview shortened. Download the file for its full contents.</em></p>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow,noarchive"><title>${escape(artifact.name)} · LottaBots</title><style>${styles}</style></head><body><main><header><div class="brand">Shared with LottaBots</div><h1>${escape(artifact.name)}</h1>${artifact.description ? `<p>${escape(artifact.description)}</p>` : ''}<div class="actions"><a class="download" href="${escape(file)}" download>Download file</a><small>${escape(artifact.mime)} · ${artifact.bytes.toLocaleString('en-US')} bytes</small></div></header><article>${preview}</article><footer>Published version ${artifact.version ?? 1}. Read-only. Anyone with this link can view and download this file.</footer></main></body></html>`;
}
