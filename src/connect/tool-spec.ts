import type { Risk, ToolSpec } from '../agent/tools.ts';

export const stringField = (description: string) => ({ type: 'string', description });
export const pageToken = stringField('nextPageToken from the previous result, to read the next page.');

export function spec(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  risk: Risk = 'read',
): ToolSpec {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    risk,
    ...(risk === 'read' && { external: true }),
  };
}

export function outside(value: unknown) {
  const text = JSON.stringify(value);
  return { content: text.length > 16_000 ? text.slice(0, 16_000) + '… (truncated)' : text, external: true };
}

export const validDate = (s: string) =>
  /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
