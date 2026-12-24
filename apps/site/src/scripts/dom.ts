/** Utilitários de DOM dos scripts do site (texto sempre por `textContent`, nunca HTML de dados). */

type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | undefined> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    element.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    element.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return element;
}

export function byId(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`elemento #${id} não encontrado`);
  return element;
}

/** Como `byId`, conferindo o tipo do elemento (ex.: `byIdOf('checkout', HTMLFormElement)`). */
export function byIdOf<T extends HTMLElement>(id: string, type: abstract new (...args: never[]) => T): T {
  const element = byId(id);
  if (!(element instanceof type)) throw new Error(`elemento #${id} não é do tipo esperado`);
  return element;
}
