// Remote Markdown images never use relative application endpoints or embedded data.
export function markdownImageURL(source: string | undefined): string | null {
  if (!source || /[\u0000-\u0020\u007f]/u.test(source)) return null;
  try {
    const url = new URL(source);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
