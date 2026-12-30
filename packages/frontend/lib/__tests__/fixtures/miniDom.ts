/**
 * Just enough of a page for react-dom to run hooks and components in a node test: elements, text and focus, no layout.
 * Import this before react-dom.
 */
class MiniNode {
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  attributes: Record<string, unknown> = {};
  style = { setProperty() {} };
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  tagName: string;
  nodeValue = '';
  [key: string]: any;

  constructor(public nodeType: number, public nodeName: string, public ownerDocument: any) {
    this.tagName = nodeName;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get selected() { return this.isSelected === true; }
  set selected(on: boolean) {
    if (on) this.parentNode?.options.forEach((option) => { option.isSelected = false; });
    this.isSelected = on;
  }
  get options() { return this.all((node) => node.nodeName === 'OPTION'); }
  set textContent(text: string) {
    this.childNodes = [];
    if (text) this.appendChild(this.ownerDocument.createTextNode(text));
  }
  insertBefore(node: MiniNode, before: MiniNode | null) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node: MiniNode) { return this.insertBefore(node, null); }
  removeChild(node: MiniNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  contains(node: MiniNode | null): boolean {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = value;
    if (name === 'value' && this.nodeName === 'OPTION') this.value = value;
  }
  removeAttribute(name: string) { delete this.attributes[name]; }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  hasAttribute(name: string) { return name in this.attributes; }
  addEventListener() {}
  removeEventListener() {}
  focus() { this.ownerDocument.activeElement = this; }
  getBoundingClientRect() { return { top: 0, height: 0, bottom: 0 }; }
  all(match: (node: MiniNode) => boolean): MiniNode[] {
    return this.childNodes.flatMap((node) => [...(match(node) ? [node] : []), ...node.all(match)]);
  }
  byId(id: string) { return this.all((node) => node.attributes.id === id)[0]; }
  /** Calls the React handler on this element. */
  fire(handler: string, event: unknown) {
    const props = Object.keys(this).find((key) => key.startsWith('__reactProps$'));
    this[props!][handler](event);
  }
}

const doc: any = new MiniNode(9, '#document', null);
doc.createElement = (name: string) => new MiniNode(1, name.toUpperCase(), doc);
doc.createElementNS = (_ns: string, name: string) => doc.createElement(name);
doc.createTextNode = (text: string) => Object.assign(new MiniNode(3, '#text', doc), { nodeValue: text });
doc.documentElement = doc.appendChild(doc.createElement('html'));
doc.body = doc.documentElement.appendChild(doc.createElement('body'));
doc.activeElement = doc.body;
const win: any = {
  document: doc,
  location: { href: 'http://localhost/' },
  addEventListener() {},
  removeEventListener() {},
  getSelection: () => null,
  HTMLIFrameElement: class {},
};
win.window = win;
doc.defaultView = win;
Object.assign(globalThis, { window: win, document: doc, IS_REACT_ACT_ENVIRONMENT: true });

export const newRoot = (): MiniNode => doc.createElement('div');
