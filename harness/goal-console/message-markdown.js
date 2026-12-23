import {Lexer} from './vendor/chat-markdown-parser.js?v=1';

const namedEntities = new Map();
let entityParser;

function decodeReferences(text) {
  // Give the HTML entity decoder exactly one reference, never message markup.
  return text.replace(/&(?:[a-z][a-z0-9]{0,31}|#\d{1,7}|#x[\da-f]{1,6});/gi, reference => {
    if (namedEntities.has(reference)) return namedEntities.get(reference);
    entityParser ??= new DOMParser();
    const parsed = entityParser.parseFromString('<i title="' + reference + '"></i>', 'text/html');
    const value = parsed.body.firstElementChild.getAttribute('title');
    if (!reference.startsWith('&#') && value !== reference) namedEntities.set(reference, value);
    return value;
  });
}

function renderChildren(parent, tokens) {
  for (const token of tokens) {
    const child = renderToken(token);
    if (child) parent.appendChild(child);
  }
  return parent;
}

function textNode(text) {
  return document.createTextNode(text);
}

function renderLink(token) {
  const image = token.type === 'image';
  const label = token.autolink ? textNode(token.text) : renderChildren(document.createDocumentFragment(), token.tokens);
  const content = image ? textNode(label.textContent || '图片') : label;
  const href = token.autolink ? token.href : decodeReferences(token.href);
  if (!href.trim() || /[\u0000-\u001f\u007f]/.test(href)) return content;
  let url;
  try { url = new URL(href, document.baseURI); } catch { return content; }
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return content;
  if (image && url.origin === new URL(document.baseURI).origin && ['http:', 'https:'].includes(url.protocol)) {
    const img = document.createElement('img');
    img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    img.alt = label.textContent;
    if (token.title) img.title = decodeReferences(token.title);
    img.src = url.href;
    return img;
  }
  // An external image keeps its clickable caption without contacting its host on page load.
  const link = document.createElement('a');
  link.setAttribute('href', url.href);
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener noreferrer');
  if (token.title) link.title = decodeReferences(token.title);
  if (image) link.className = 'markdown-image-link';
  link.appendChild(content);
  return link;
}

function renderTable(token) {
  const wrapper = document.createElement('div');
  wrapper.className = 'markdown-table-scroll';
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', '表格');
  const table = document.createElement('table');
  wrapper.appendChild(table);
  for (const [section, rows] of [['thead', [token.header]], ['tbody', token.rows]]) {
    const group = document.createElement(section);
    table.appendChild(group);
    for (const cells of rows) {
      const row = document.createElement('tr');
      group.appendChild(row);
      for (const cell of cells) {
        const element = document.createElement(cell.header ? 'th' : 'td');
        if (cell.header) element.setAttribute('scope', 'col');
        if (cell.align) element.setAttribute('align', cell.align);
        row.appendChild(renderChildren(element, cell.tokens));
      }
    }
  }
  return wrapper;
}

function renderToken(token) {
  switch (token.type) {
    case 'space':
    case 'def':
      return null;
    case 'paragraph':
      return renderChildren(document.createElement('p'), token.tokens);
    case 'heading':
      return renderChildren(document.createElement('h' + token.depth), token.tokens);
    case 'blockquote':
    case 'em':
    case 'strong':
    case 'del':
      return renderChildren(document.createElement(token.type), token.tokens);
    case 'br':
    case 'hr':
      return document.createElement(token.type);
    case 'list': {
      const list = document.createElement(token.ordered ? 'ol' : 'ul');
      if (token.ordered && token.start !== 1) list.setAttribute('start', token.start);
      if (token.items.some(item => item.task)) list.className = 'task-list';
      return renderChildren(list, token.items);
    }
    case 'list_item': {
      const item = document.createElement('li');
      if (token.task) item.className = 'task-list-item';
      return renderChildren(item, token.tokens);
    }
    case 'checkbox': {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.disabled = true;
      box.checked = token.checked;
      box.setAttribute('aria-label', token.checked ? '已完成' : '未完成');
      return box;
    }
    case 'table':
      return renderTable(token);
    case 'code':
    case 'codespan': {
      const code = document.createElement('code');
      code.textContent = token.text;
      if (token.type === 'codespan') return code;
      const language = token.lang?.trim().split(/\s+/, 1)[0];
      if (language && /^[\w+#.-]+$/.test(language)) code.className = 'language-' + language;
      const pre = document.createElement('pre');
      pre.appendChild(code);
      return pre;
    }
    case 'link':
    case 'image':
      return renderLink(token);
    case 'text':
      if (token.tokens) return renderChildren(document.createDocumentFragment(), token.tokens);
      return textNode(token.escaped ? token.text : decodeReferences(token.text));
    case 'escape':
      return textNode(token.text);
    case 'html':
      // An explicit Markdown table line break is common in both conversations.
      if (/^<br\s*\/?\s*>$/i.test(token.text)) return document.createElement('br');
      return textNode(token.text);
    default:
      return textNode(token.raw);
  }
}

export function renderMarkdown(text) {
  const fragment = document.createDocumentFragment();
  try {
    return renderChildren(fragment, Lexer.lex(text, {gfm: true}));
  } catch (error) {
    // Preserve a deeply nested message if it exceeds the browser's call stack.
    if (!(error instanceof RangeError)) throw error;
    fragment.textContent = text;
    return fragment;
  }
}
