import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  decodeXmlCharacterReferences,
  escapeXmlTextAndAttribute,
  parseXmlDocumentSync,
  visitXmlPlistEntries,
} from '@agent-device/xml';

test('parseXmlDocumentSync preserves ordered nodes with attributes and decoded text', () => {
  const nodes = parseXmlDocumentSync(
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0">',
      '<dict>',
      '<key>CFBundleDisplayName</key>',
      '<string escaped="&quot;yes&quot;">Example &amp; App</string>',
      '<empty enabled="true"/>',
      '</dict>',
      '</plist>',
    ].join(''),
  );

  assert.deepEqual(nodes, [
    {
      name: 'plist',
      attributes: { version: '1.0' },
      text: null,
      children: [
        {
          name: 'dict',
          attributes: {},
          text: null,
          children: [
            { name: 'key', attributes: {}, text: 'CFBundleDisplayName', children: [] },
            {
              name: 'string',
              attributes: { escaped: '"yes"' },
              text: 'Example & App',
              children: [],
            },
            { name: 'empty', attributes: { enabled: 'true' }, text: null, children: [] },
          ],
        },
      ],
    },
  ]);
});

test('parseXmlDocumentSync reads cdata text and skips declarations', () => {
  const nodes = parseXmlDocumentSync(
    [
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<root>',
      '<!-- ignored -->',
      '<value><![CDATA[  <raw>&text</raw>  ]]></value>',
      '</root>',
    ].join(''),
  );

  assert.equal(nodes[0]?.children[0]?.text, '<raw>&text</raw>');
});

test('an overlapping comment delimiter preserves the following root', () => {
  const roots = parseXmlDocumentSync('<!---><root/><!-- x -->');
  assert.equal(roots.length, 1);
  assert.equal(roots[0]?.name, 'root');
});

test('declaration delimiters inside comments and processing instructions stay literal', () => {
  for (const markup of ["<!-- it's ignored ]> -->", "<?note it's ignored ]> ?>"]) {
    const xml = `<!DOCTYPE root [${markup} <!ENTITY value "<!--">]><root/>`;
    const roots = parseXmlDocumentSync(xml);
    assert.equal(roots.length, 1);
    assert.equal(roots[0]?.name, 'root');
  }
});

test('a complete subset comment or processing instruction cannot close the declaration', () => {
  for (const subset of [
    '<!-- a ]> b -->',
    '<?pi a ]> b ?>',
    '<!-- ]>-->',
    '<!ENTITY a "q"><!-- x ]> y -->',
  ]) {
    const declaration = `<!DOCTYPE d [${subset}`;
    assert.throws(
      () => parseXmlDocumentSync(`${declaration}<root/>`),
      /XML declaration is not closed/,
    );
    assert.equal(parseXmlDocumentSync(`${declaration}]><root/>`)[0]?.name, 'root');
  }
});

test('declarations outside an internal subset end at the first unquoted closing bracket', () => {
  for (const markup of ['<!-- -->', '<?note?>']) {
    const roots = parseXmlDocumentSync(`<!DOCTYPE root SYSTEM "a"${markup}<root/>`);
    assert.equal(roots[0]?.name, 'root');
  }
});

test('unterminated markup inside a subset preserves the following root', () => {
  for (const opener of ['<!--', '<?']) {
    const roots = parseXmlDocumentSync(`<!DOCTYPE root [${opener} x <a> b]><root/>`);
    assert.deepEqual(
      roots.map((node) => node.name),
      ['root'],
    );
  }
});

test('unterminated top-level markup still requires its own closing delimiter', () => {
  assert.throws(() => parseXmlDocumentSync('<!-- x'), /Comment is not closed/);
  assert.throws(() => parseXmlDocumentSync('<? x'), /Processing instruction is not closed/);
});

test('parseXmlDocumentSync skips UTF-8 byte order marks', () => {
  const nodes = parseXmlDocumentSync('\uFEFF<root/>');

  assert.equal(nodes[0]?.name, 'root');
});

test('parseXmlDocumentSync with trimText false keeps the spacing a value is written with', () => {
  const nodes = parseXmlDocumentSync(
    [
      '<dict>',
      '  ',
      '<key>  Name  </key>',
      '<string>  Padded  </string>',
      '<string>   </string>',
      '<string></string>',
      '</dict>',
    ].join('\n'),
    { trimText: false },
  );

  const values = nodes[0]!.children;
  assert.equal(values[0]?.text, '  Name  ');
  assert.equal(values[1]?.text, '  Padded  ');
  assert.equal(values[2]?.text, '   ');
  assert.equal(values[3]?.text, null);
});

test('parseXmlDocumentSync with trimText false joins each text segment as written', () => {
  const nodes = parseXmlDocumentSync('<value>foo<![CDATA[  bar  ]]>baz</value>', {
    trimText: false,
  });

  assert.equal(nodes[0]?.text, 'foo  bar  baz');
});

test('parseXmlDocumentSync with trimText false keeps text a CDATA section alone holds', () => {
  const nodes = parseXmlDocumentSync(['<value>', '<![CDATA[ spaced ]]>', '</value>'].join('\n'), {
    trimText: false,
  });

  assert.equal(nodes[0]?.text, '\n spaced \n');
});

test('parseXmlDocumentSync rejects mismatched closing tags', () => {
  assert.throws(() => parseXmlDocumentSync('<root><child></root>'), /Expected <\/child>/);
});

test('parseXmlDocumentSync does not expand custom doctype entities', () => {
  const nodes = parseXmlDocumentSync(
    '<!DOCTYPE root [<!ENTITY secret "expanded">]><root>&secret;</root>',
  );

  assert.equal(nodes[0]?.text, '&secret;');
});

test('parseXmlDocumentSync rejects unsafe attribute names', () => {
  for (const attributeName of [
    '__defineGetter__',
    '__defineSetter__',
    '__proto__',
    'constructor',
    'prototype',
  ]) {
    assert.throws(
      () => parseXmlDocumentSync(`<root ${attributeName}="polluted"/>`),
      new RegExp(`Unsupported XML attribute name "${attributeName}"`),
    );
  }
});

test('parseXmlDocumentSync rejects excessive nesting depth', () => {
  const xml = `${'<node>'.repeat(257)}${'</node>'.repeat(257)}`;

  assert.throws(() => parseXmlDocumentSync(xml), /Maximum XML nesting depth/);
});

test('parseXmlDocumentSync rejects documents above the configured size limit', () => {
  assert.throws(
    () => parseXmlDocumentSync('<root>oversized</root>', { maxDocumentChars: 10 }),
    /XML document exceeds maximum supported size of 10 characters/,
  );
});

test('decodeXmlCharacterReferences decodes predefined and numeric references only', () => {
  assert.equal(
    decodeXmlCharacterReferences('&amp;&lt;&gt;&quot;&apos;&#65;&#x1f680;&#X1F680;&custom;'),
    '&<>"\'A🚀🚀&custom;',
  );
  assert.equal(decodeXmlCharacterReferences('unterminated &amp'), 'unterminated &amp');
  assert.equal(decodeXmlCharacterReferences('invalid &#x110000;'), 'invalid &#x110000;');
});

test('escapeXmlTextAndAttribute escapes text and quoted attribute delimiters', () => {
  assert.equal(
    escapeXmlTextAndAttribute(`Fish & Chips <tag value="one">it's ready</tag>`),
    'Fish &amp; Chips &lt;tag value=&quot;one&quot;&gt;it&apos;s ready&lt;/tag&gt;',
  );
});

test('visitXmlPlistEntries pairs each key with the value after it at every depth', () => {
  const visited: Array<[string, string]> = [];
  visitXmlPlistEntries(
    parseXmlDocumentSync(
      [
        '<plist><dict>',
        '<key>Name</key><string>Example</string>',
        '<key>Nested</key><dict><key>Inner</key><integer>7</integer></dict>',
        '<key></key><string>skipped: empty key</string>',
        '</dict></plist>',
      ].join(''),
    ),
    (key, valueNode) => visited.push([key, valueNode.name]),
  );

  assert.deepEqual(visited, [
    ['Name', 'string'],
    ['Nested', 'dict'],
    ['Inner', 'integer'],
  ]);
});
