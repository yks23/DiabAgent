import assert from 'node:assert/strict';
import test from 'node:test';
import domino from '@mixmark-io/domino';
import {renderMarkdown} from '../goal-console/message-markdown.js';

const base = 'https://example.org/agent-console/';
globalThis.document = domino.createDocument();
Object.defineProperty(document, 'baseURI', {value: base});
globalThis.DOMParser = class {
  parseFromString(html) { return domino.createDocument(html); }
};

function render(text) {
  const body = document.createElement('article');
  body.appendChild(renderMarkdown(text));
  return body;
}

test('render nested GitHub Markdown as semantic, copyable content', () => {
  const body = render([
    '# **血糖记录**', '', '> 建议', '>', '> - [x] 复核', '>', '>   3. `IOB`', '>   4. ~~旧项~~', '',
    '| 时间 | 读数 |', '| :--- | ---: |', '| *午后* | 5.0<br>mmol/L |', '',
    '```javascript', 'if (x < 6 && y) {', '  check("<strong>");', '}', '```', '',
    '---', '', '链接 [记录][log]。', '', '[log]: ./records',
  ].join('\n'));
  assert.equal(body.querySelector('h1 > strong').textContent, '血糖记录');
  const check = body.querySelector('blockquote > ul.task-list > li.task-list-item input');
  assert.equal(check.checked, true);
  assert.equal(check.disabled, true);
  assert.equal(body.querySelector('li ol').getAttribute('start'), '3');
  assert.equal(body.querySelector('li ol li code').textContent, 'IOB');
  assert.equal(body.querySelector('li ol li del').textContent, '旧项');
  assert.equal(body.querySelector('.markdown-table-scroll table th[align="right"]').textContent, '读数');
  assert.equal(body.querySelector('tbody td em').textContent, '午后');
  assert.ok(body.querySelector('tbody td br'));
  assert.equal(body.querySelector('pre > code.language-javascript').textContent,
    'if (x < 6 && y) {\n  check("<strong>");\n}');
  assert.ok(body.querySelector('hr'));
  assert.equal(body.querySelector('a').getAttribute('href'), base + 'records');
});

test('entities, literal code, native line breaks and incomplete fences retain their text', () => {
  const body = render('A&amp;B &copy; &#29483; &notAReference;  \n`<x> &amp;`\n\n```sh\necho "<html>"');
  assert.equal(body.querySelector('p').textContent, 'A&B © 猫 &notAReference;<x> &amp;');
  assert.ok(body.querySelector('p br'));
  assert.equal(body.querySelector('pre code').textContent, 'echo "<html>"');
  assert.equal(render('<https://example.org/?a&amp;b>').querySelector('a').textContent, 'https://example.org/?a&amp;b');
});

test('raw markup stays literal, unsafe protocols collapse to captions and external images require a click', () => {
  const body = render([
    '<custom-widget hidden>样例</custom-widget>', '', '![图 **A**](https://media.example.org/graph.png)',
    '[旧目标](JaVa&#x73;cript&colon;unused) [数据](data:text/plain,abc) [本地](file:///example)',
    '[链接](https://example.org/?a=1&amp;b=2 "说明")',
  ].join('\n'));
  assert.equal(body.querySelectorAll('custom-widget, img, iframe, script, style').length, 0);
  assert.ok(body.textContent.includes('<custom-widget hidden>样例</custom-widget>'));
  assert.ok(body.textContent.includes('旧目标 数据 本地'));
  const links = Array.from(body.querySelectorAll('a'));
  assert.deepEqual(links.map(link => link.textContent), ['图 A', '链接']);
  assert.equal(links[1].getAttribute('href'), 'https://example.org/?a=1&b=2');
  assert.equal(links[1].getAttribute('rel'), 'noopener noreferrer');
});

test('only same-origin HTTP images render, with alt text and lazy loading', () => {
  const body = render('![趋势 **图**](./trend.svg "趋势") ![外站](//media.example.org/x.png) ![不可用](data:text/plain,abc)');
  const images = body.querySelectorAll('img');
  assert.equal(images.length, 1);
  assert.equal(images[0].getAttribute('src'), base + 'trend.svg');
  assert.equal(images[0].getAttribute('alt'), '趋势 图');
  assert.equal(images[0].title, '趋势');
  assert.equal(images[0].getAttribute('loading'), 'lazy');
  const links = body.querySelectorAll('a');
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute('href'), 'https://media.example.org/x.png');
  assert.ok(body.textContent.includes('不可用'));
});
