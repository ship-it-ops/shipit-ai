// Input templates: `{{ path }}` reads a value out of what started a run. There
// is nothing to evaluate: a path is keys and array indexes, never an expression.

export interface RenderedTemplate {
  value: unknown;
  usedPlaceholder: boolean;
  /** The interpolated text passed maxLength; value is the text up to where rendering stopped. */
  overLimit?: true;
}

const PLACEHOLDER = /\{\{\s*([^{}\s]+)\s*\}\}/g;
const ONE_PLACEHOLDER = /^\{\{\s*([^{}\s]+)\s*\}\}$/;

// Own properties only, so a path cannot reach into a prototype.
function lookup(state: unknown, path: string): unknown {
  let value = state;
  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object') return undefined;
    if (Array.isArray(value) && !/^\d+$/.test(key)) return undefined;
    if (!Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function asText(value: unknown): string {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function renderTemplate(
  template: string,
  state: Record<string, unknown>,
  { maxLength = Infinity }: { maxLength?: number } = {},
): RenderedTemplate {
  const whole = ONE_PLACEHOLDER.exec(template);
  if (whole) return { value: lookup(state, whole[1]!) ?? null, usedPlaceholder: true };

  const placeholders = [...template.matchAll(PLACEHOLDER)];
  const usedPlaceholder = placeholders.length > 0;
  let value = '';
  let end = 0;
  // Checked as the text grows: a repeated placeholder multiplies its input.
  for (const match of placeholders) {
    value += template.slice(end, match.index);
    if (value.length > maxLength) return { value, usedPlaceholder, overLimit: true };
    value += asText(lookup(state, match[1]!));
    if (value.length > maxLength) return { value, usedPlaceholder, overLimit: true };
    end = match.index + match[0].length;
  }
  value += template.slice(end);
  if (value.length > maxLength) return { value, usedPlaceholder, overLimit: true };
  return { value, usedPlaceholder };
}
