import type { JsonObject } from './validation.ts';
const string = { type: 'string' },
  tool = (name: string, description: string, properties: JsonObject, required: string[]) => ({
    name,
    description,
    input_schema: { type: 'object', properties, required, additionalProperties: false },
  });
export const DOCUMENT_TOOLS = [
  tool(
    'read_document',
    'Extract text, slides or cell values from a DOCX, XLSX or PPTX. Provide exactly one shared artifactId or private working-file path. Images/layout are not rendered; spreadsheet formulas are not executed.',
    { artifactId: string, path: string },
    [],
  ),
  tool(
    'create_document',
    'Create a new Word document, Excel workbook or PowerPoint deck and a Markdown content preview as immutable shared artifacts. Simple layouts; existing files are not overwritten. Pass replacesArtifactId when revising a document; updates remain private until the owner publishes them. Use paragraphs for docx, sheets for xlsx, slides for pptx.',
    {
      name: string,
      replacesArtifactId: string,
      title: { type: 'string', maxLength: 200 },
      format: { type: 'string', enum: ['docx', 'xlsx', 'pptx'] },
      paragraphs: {
        type: 'array',
        minItems: 1,
        maxItems: 200,
        items: { type: 'string', maxLength: 10000 },
      },
      sheets: {
        type: 'array',
        minItems: 1,
        maxItems: 10,
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', maxLength: 31 },
            rows: {
              type: 'array',
              maxItems: 1000,
              items: {
                type: 'array',
                maxItems: 50,
                items: { type: ['string', 'number', 'boolean', 'null'] },
              },
            },
          },
          required: ['name', 'rows'],
          additionalProperties: false,
        },
      },
      slides: {
        type: 'array',
        minItems: 1,
        maxItems: 30,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', maxLength: 120 },
            bullets: { type: 'array', maxItems: 6, items: { type: 'string', maxLength: 240 } },
          },
          required: ['title', 'bullets'],
          additionalProperties: false,
        },
      },
    },
    ['name', 'title', 'format'],
  ),
];
export const WEB_READ_TOOL = tool(
  'read_webpage',
  'Read a public HTTPS HTML/text page without a browser. Returns extracted text and links. No login, JavaScript or redirect following. Never send private data in URLs.',
  { url: string },
  ['url'],
);
