import { record } from '../../shared/contracts/validation.ts';
import type { ContentBlock } from '../../shared/contracts/model.ts';
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
// Observe citation annotations without changing the provider stream or replay
// data. The Anthropic adapter currently omits citations_delta from its chunks.
export function searchCitations() {
  const sources = new Map<string, { url: string; title: string }>();
  const add = (value: unknown) => {
    const citation = record(value);
    if (
      typeof citation.type !== 'string' ||
      !['url_citation', 'web_search_result_location'].includes(citation.type) ||
      typeof citation.url !== 'string' ||
      citation.url.length > 4000 ||
      sources.size >= 100
    )
      return;
    let url;
    try {
      url = new URL(citation.url);
    } catch {
      return;
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
    sources.set(url.href, {
      url: url.href,
      title: typeof citation.title === 'string' ? citation.title.slice(0, 300) : url.hostname,
    });
  };
  return {
    observe(value: unknown) {
      const event = record(value);
      if (event.type === 'response.output_text.annotation.added') add(event.annotation);
      if (event.type === 'response.completed')
        for (const item of array(record(event.response).output))
          for (const part of array(record(item).content))
            for (const citation of array(record(part).annotations)) add(citation);
      if (event.type === 'content_block_delta' && record(event.delta).type === 'citations_delta')
        add(record(event.delta).citation);
      if (event.type === 'content_block_start')
        for (const citation of array(record(event.content_block).citations)) add(citation);
    },
    appendTo(content: ContentBlock[]) {
      if (!sources.size) return;
      // Provider marker syntax is not meaningful in our Markdown renderer.
      for (const part of content)
        if (part.type === 'text')
          part.text = part.text.replace(/\uE200cite\uE202[^\uE201]*\uE201/g, '');
      const escape = (value: string) =>
        value.replace(/[\\[\]<>`*_]/g, '\\$&').replace(/[\r\n]/g, ' ');
      const links = [...sources.values()].map(
        ({ url, title }, i) =>
          `[${i + 1}. ${escape(title || new URL(url).hostname)}](<${url.replace(/[<>\s]/g, (c) => encodeURIComponent(c))}>)`,
      );
      content.push({ type: 'text', text: `Sources: ${links.join(' · ')}` });
    },
  };
}

export function observeSearchStream(
  response: Response,
  collector?: ReturnType<typeof searchCitations> | null,
) {
  if (!collector || !response.body) return response;
  let buffer = '';
  const decoder = new TextDecoder();
  const line = (value: string) => {
    if (!value.startsWith('data:')) return;
    const data = value.slice(5).trim();
    if (!data || data === '[DONE]') return;
    collector.observe(JSON.parse(data));
  };
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const value = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (value.length > 2_000_000) throw new Error('Search event exceeds its limit');
        line(value);
      }
      if (buffer.length > 2_000_000) throw new Error('Search event exceeds its limit');
      controller.enqueue(chunk);
    },
    flush() {
      buffer += decoder.decode();
      if (buffer) line(buffer);
    },
  });
  return new Response(response.body.pipeThrough(stream), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
