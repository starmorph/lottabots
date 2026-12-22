/** HTML previews run scripts in an opaque-origin frame, never in the application document. */
export const artifactHtmlSandbox = 'allow-scripts';
export const artifactHtmlPolicy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export function isHtmlArtifact(artifact: { mime: string; name: string }): boolean {
  const mime = artifact.mime.split(';')[0].trim().toLowerCase();
  return (
    mime === 'text/html' ||
    (['text/plain', 'application/octet-stream'].includes(mime) && /\.html?$/i.test(artifact.name))
  );
}

/** Put the policy before any untrusted markup; later policies cannot loosen it. */
export function artifactHtmlDocument(source: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${artifactHtmlPolicy}"><meta name="referrer" content="no-referrer">${source}`;
}
