import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import type { Components } from 'react-markdown';
import { createContext, memo, useContext } from 'react';
import remarkGfm from 'remark-gfm';
import type { ElementContent } from 'hast';
import { MarkdownImage } from './markdown-image';
import { MermaidDiagram } from './mermaid-diagram';
import { isMermaidLanguage } from '../mermaid/protocol';
import type { Artifact } from '../lib/api';
import { isPreviewImage, markdownArtifact } from '../lib/markdown-artifacts';
import { PrivateImage } from './private-image';

export const MarkdownArtifacts = createContext<{
  artifacts: Artifact[];
  onArtifact: (id: string) => void;
} | null>(null);
function containsImage(node: ElementContent): boolean {
  return node.type === 'element' && (node.tagName === 'img' || node.children.some(containsImage));
}
const components: Components = {
  pre: ({ children, node }) => {
    const code = node?.children[0];
    if (
      code?.type === 'element' &&
      code.tagName === 'code' &&
      Array.isArray(code.properties.className) &&
      code.properties.className.some(
        (value) =>
          typeof value === 'string' &&
          value.startsWith('language-') &&
          isMermaidLanguage(value.slice(9)),
      )
    ) {
      return (
        <MermaidDiagram
          source={code.children.map((child) => (child.type === 'text' ? child.value : '')).join('')}
        />
      );
    }
    return <pre>{children}</pre>;
  },
  a: function ArtifactLink({ href, children, node }) {
    const context = useContext(MarkdownArtifacts);
    if (node?.children.some(containsImage)) return <span>{children}</span>;
    const artifact = context && markdownArtifact(href, context.artifacts);
    return artifact ? (
      <button
        type="button"
        className="markdown-artifact-link"
        onClick={() => context.onArtifact(artifact.id)}
      >
        {children}
      </button>
    ) : (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  img: function ArtifactImage({ src, alt }) {
    const context = useContext(MarkdownArtifacts);
    const artifact = context && markdownArtifact(src, context.artifacts);
    if (!artifact || !isPreviewImage(artifact)) return <MarkdownImage src={src} alt={alt} />;
    return (
      <button
        type="button"
        className="markdown-image-thumbnail markdown-artifact-image"
        aria-label={`Preview image: ${alt || artifact.name}`}
        onClick={() => context.onArtifact(artifact.id)}
      >
        <PrivateImage
          src={`/api/artifacts/${artifact.id}/file`}
          alt={alt || artifact.name}
          loading="lazy"
        />
      </button>
    );
  },
};
export const Markdown = memo(function Markdown({ children }: { children: string }) {
  const context = useContext(MarkdownArtifacts);
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={components}
        urlTransform={(url) =>
          context && markdownArtifact(url, context.artifacts) ? url : defaultUrlTransform(url)
        }
      >
        {children}
      </ReactMarkdown>
    </div>
  );
});
