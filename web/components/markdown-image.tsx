import { useState } from 'react';
import { createPortal } from 'react-dom';
import { markdownImageURL } from '../lib/markdown-image';
import { Modal } from './ui';
import './markdown-image.css';

export function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const url = markdownImageURL(src);
  return url ? (
    <RemoteImage key={url} url={url} label={alt || 'Image'} />
  ) : (
    <span className="text-muted">[Image: {alt || 'unavailable image'}]</span>
  );
}

function RemoteImage({ url, label }: { url: string; label: string }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      {failed ? (
        <span className="text-muted">Image unavailable: {label}</span>
      ) : (
        <button
          type="button"
          className="markdown-image-thumbnail"
          aria-label={`Preview image: ${label}`}
          onClick={() => setOpen(true)}
        >
          <img
            src={url}
            alt={label}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setFailed(true)}
          />
        </button>
      )}
      {open &&
        createPortal(
          <Modal title={label} className="image-preview-modal" onClose={() => setOpen(false)}>
            {failed ? (
              <p role="status">Couldn’t load this image.</p>
            ) : (
              <img
                className="markdown-image-preview"
                src={url}
                alt={label}
                referrerPolicy="no-referrer"
                onError={() => setFailed(true)}
              />
            )}
          </Modal>,
          document.body,
        )}
    </>
  );
}
