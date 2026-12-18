// Input templates: `{{ path }}` reads a value out of what started a run. There
// is nothing to evaluate: a path is keys and array indexes, never an expression.

export interface RenderedTemplate {
  value: unknown;
  usedPlaceholder: boolean;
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

export function renderTemplate(template: string, state: Record<string, unknown>): RenderedTemplate {
  const whole = ONE_PLACEHOLDER.exec(template);
  if (whole) return { value: lookup(state, whole[1]!) ?? null, usedPlaceholder: true };
  let usedPlaceholder = false;
  const value = template.replace(PLACEHOLDER, (_match, path: string) => {
    usedPlaceholder = true;
    return asText(lookup(state, path));
  });
  return { value, usedPlaceholder };
}
