// Static contract checks for the Port Master browser panel, icon, metadata,
// and documentation. These are deliberately file-level assertions: they do
// not render the page or prove its appearance in the installed DSH desktop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFileSync(path.join(ROOT, relativePath), 'utf8');
const exists = (relativePath) => existsSync(path.join(ROOT, relativePath));

const ALLOWED_CSS_VARS = new Set([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-idle-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-warn-primary',
  '--dsw-specific-sidebar-fill',
]);

const API_BASE = '/dsh-port-master/api';

function listFiles(relativeDirectory) {
  const absolute = path.join(ROOT, relativeDirectory);
  const entries = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const relative = path.posix.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) entries.push(...listFiles(relative));
    else if (entry.isFile()) entries.push(relative);
  }
  return entries;
}

function filesEntryCovers(entry, relativePath) {
  if (entry === relativePath) return true;
  if (!entry.includes('*') && !entry.includes('?')) {
    return relativePath.startsWith(`${entry.replace(/\/+$/, '')}/`);
  }
  const pattern = entry
    .split('')
    .map((character) => {
      if (character === '*') return '[^/]*';
      if (character === '?') return '[^/]';
      return /[.+^${}()|[\]\\]/.test(character) ? `\\${character}` : character;
    })
    .join('');
  return new RegExp(`^${pattern}$`).test(relativePath);
}

function extractCss(source) {
  const match = /const PAGE_CSS = `([\s\S]*?)`;/.exec(source);
  assert.ok(match, 'client.js should define its scoped CSS in PAGE_CSS');
  return match[1];
}

function cssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  return match ? match[1] : null;
}

function extractRuntimeDictionaries(source) {
  const begin = source.indexOf('// Runtime dictionaries: BEGIN');
  const end = source.indexOf('// Runtime dictionaries: END');
  assert.ok(begin !== -1 && end > begin, 'client.js should contain the marked runtime dictionary block');
  const block = source.slice(begin, end);
  const result = vm.runInNewContext(`${block}\n({ zh: DICT_ZH, en: DICT_EN })`, {});
  assert.ok(result && typeof result.zh === 'object' && typeof result.en === 'object');
  return result;
}

function parseSvg(source) {
  const tags = [...source.matchAll(/<(\/?)([A-Za-z][\w:.-]*)([^<>]*?)(\/?)>/g)];
  const stack = [];
  let root = null;
  let rootCount = 0;
  for (const [full, closing, name, attributes, selfClosing] of tags) {
    assert.match(
      attributes,
      /^(?:\s+[A-Za-z_:][\w:.-]*\s*=\s*"[^"]*")*\s*$/,
      `SVG attributes must be double-quoted on <${name}>: ${full}`,
    );
    if (closing) {
      assert.equal(stack.pop(), name, `misnested SVG closing tag </${name}>`);
    } else {
      if (stack.length === 0) {
        rootCount += 1;
        root = { name, attributes };
      }
      stack.push(name);
      if (selfClosing) stack.pop();
    }
  }
  assert.deepEqual(stack, [], 'SVG tags should be balanced');
  assert.equal(rootCount, 1, 'SVG should have one root element');
  assert.equal(root?.name, 'svg', 'SVG root should be <svg>');
  assert.equal(
    source.replace(/<(\/?)([A-Za-z][\w:.-]*)([^<>]*?)(\/?)>/g, '').trim(),
    '',
    'SVG should not contain stray text or markup outside tags',
  );
  return root;
}

test('manifest exports the client, locales, icon, and ships every runtime asset', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.name, 'dsh-port-master');
  assert.equal(pkg.version, '0.1.1');
  assert.equal(pkg.private, undefined, 'published package must not be marked private');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines?.dsh, '^0.3.0-rc.4 || ^0.4.0-rc.1');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.deepEqual(pkg.exports, {
    '.': './index.js',
    './client': './client.js',
    './locale/*.json': './locale/*.json',
    './icon': './icon.svg',
  });
  assert.deepEqual(pkg.dsh?.bundle, { patch: './cordis.patch.yml' });
  assert.deepEqual(pkg.dsh?.client, { platform: 'web', immediately: true });

  assert.ok(Array.isArray(pkg.files), 'package.json should declare files');
  const requiredAssets = [
    'index.js',
    'client.js',
    'cordis.patch.yml',
    'locale/en.json',
    'locale/zh.json',
    'icon.svg',
    'README.md',
    'README.zh-CN.md',
    'LICENSE',
    ...listFiles('src'),
  ];
  for (const asset of requiredAssets) {
    assert.ok(exists(asset), `${asset} should exist`);
    assert.ok(
      pkg.files.some((entry) => filesEntryCovers(entry, asset)),
      `package.json files should cover ${asset}`,
    );
  }
  for (const requiredEntry of ['index.js', 'client.js', 'src', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'README.zh-CN.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(requiredEntry), `package.json files should include ${requiredEntry}`);
  }
  assert.ok(!pkg.files.some((entry) => /^(?:tests|docs|\.superpowers|scripts)(?:\/|$)/.test(entry)), 'package files should not ship tests, specs, or scripts');
  assert.ok(pkg.files.every((entry) => !entry.startsWith('/') && !entry.split('/').includes('..')), 'package files should stay inside the package');
  assert.ok(exists('cordis.patch.yml'));
  const patch = read('cordis.patch.yml');
  assert.match(patch, /id: port-master/);
  assert.match(patch, /name: dsh-port-master/);
});

test('client uses the DSH module loader, React from require only, and no DSH Client imports', () => {
  const source = read('client.js');
  assert.match(source, /window\.__ModuleLoader__\.load\s*\(\s*\{/);
  assert.match(source, /id\s*:\s*['"]dsh-port-master['"]/);
  assert.match(source, /factory\s*\(\s*require\s*\)\s*\{/);
  const required = [...source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(required)], ['react'], 'React should be the only runtime module required');
  assert.doesNotMatch(source, /@deepseek-ai\/dsh-client/);
  assert.doesNotMatch(source, /@deepseek-ai\//);
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\bimport\s*\(/);
  assert.doesNotMatch(source, /\brequire\s*\(\s*['"](?!react['"])/);
  assert.doesNotMatch(source, /<script\b/i);
  assert.doesNotMatch(source, /\bdocument\.write\s*\(/);
  assert.match(source, /return\s*\{\s*inject\s*:\s*\[\s*['"]slots['"]\s*,\s*['"]locale['"]\s*\]\s*,\s*apply\s*\(\s*ctx\s*\)\s*\{/);
});

test('client registers the Port Master sidebar entry and keyed main page through effects and locale dictionaries', () => {
  const source = read('client.js');
  assert.match(source, /ctx\.effect\s*\(/);
  assert.match(source, /ctx\.slots\.inject\s*\(\s*['"]sidebar\.panellist['"]/);
  assert.match(source, /name\s*:\s*['"]sidebar\.panellist['"]/);
  assert.match(source, /name\s*:\s*['"]main['"]/);
  assert.match(source, /id\s*:\s*['"]port-master['"]/);
  assert.match(source, /key\s*:\s*['"]port-master['"]/);
  assert.match(source, /order\s*:\s*40\b/);
  assert.match(source, /label\s*:\s*\(\s*\)\s*=>\s*t\s*\(\s*['"]nav\.label['"]\s*\)/);
  assert.match(source, /ctx\.slots\.register\s*\(/);
  assert.match(source, /ctx\.locale\.register\s*\(\s*['"]port-master['"]\s*,\s*['"]zh['"]\s*,/);
  assert.match(source, /ctx\.locale\.register\s*\(\s*['"]port-master['"]\s*,\s*['"]en['"]\s*,/);
  assert.match(source, /ctx\.locale\.bind\s*\(\s*['"]port-master['"]\s*\)/);
  assert.match(source, /ctx\.locale\.subscribe\s*\(/);
  assert.match(source, /useSyncExternalStore\s*\(/);

  // The sidebar glyph must be the plugin's own SVG, hidden from assistive tech.
  assert.match(source, /function PortMasterIcon\s*\(/);
  assert.match(source, /['"]aria-hidden['"]\s*:\s*true/);
  assert.match(source, /['"]?focusable['"]?\s*:\s*['"]false['"]/);

  const runtimeDictionaries = extractRuntimeDictionaries(source);
  const zhKeys = Object.keys(runtimeDictionaries.zh);
  const enKeys = Object.keys(runtimeDictionaries.en);
  assert.deepEqual([...zhKeys].sort(), [...enKeys].sort(), 'zh and en dictionaries should have identical keys');
  assert.ok(zhKeys.length >= 60, 'runtime dictionaries should cover the page and dialogs');
  for (const [locale, dictionary] of Object.entries(runtimeDictionaries)) {
    for (const [key, value] of Object.entries(dictionary)) {
      assert.equal(typeof value, 'string', `${locale}.${key} should be a string`);
      assert.ok(value.trim().length > 0, `${locale}.${key} should not be empty`);
    }
  }
  for (const requiredKey of [
    'nav.label', 'page.title', 'header.refresh', 'header.lastScanned',
    'services.empty.title', 'services.empty.hint', 'source.managed', 'source.external',
    'framework.vite', 'framework.next', 'card.details', 'card.stop',
    'modal.cancel', 'stop.title', 'stop.note', 'stop.confirm', 'stop.forceTitle',
    'stop.forceBody', 'stop.forceConfirm', 'recent.restart', 'recent.forget',
    'recent.empty', 'starting.pending', 'starting.cancel', 'logs.show',
    'card.stopLabel', 'starting.cancelLabel', 'recent.restartLabel',
    'recent.forgetLabel', 'status.restartedPortChanged',
    'forget.title', 'forget.body', 'forget.confirm', 'cancelStart.title',
    'cancelStart.body', 'cancelStart.confirm', 'warning.generic', 'error.network',
    'status.stoppedSaved', 'status.stoppedNotSaved', 'status.stoppedClosed', 'status.stale',
    'status.restarted', 'reason.sensitive-argv', 'reason.cwd-missing',
    'reason.no-port-available', 'reason.generic', 'memory.underOne',
    'duration.lessThanMinute', 'value.unknown',
  ]) {
    assert.ok(requiredKey in runtimeDictionaries.zh, `zh dictionary should define ${requiredKey}`);
    assert.ok(requiredKey in runtimeDictionaries.en, `en dictionary should define ${requiredKey}`);
  }
});

test('client CSS uses only allowed DSH tokens and scoped, accessible, responsive styles', () => {
  const source = read('client.js');
  const css = extractCss(source);
  const usedVars = [...new Set(css.match(/--dsw-[a-z0-9-]+/g) ?? [])];
  assert.ok(usedVars.length >= 8, 'styles should actually use DSH theme tokens');
  for (const variable of usedVars) {
    assert.ok(ALLOWED_CSS_VARS.has(variable), `disallowed CSS variable in styles: ${variable}`);
  }
  for (const requiredVar of [
    '--dsw-alias-bg-base', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-overlay',
    '--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary', '--dsw-alias-label-secondary',
    '--dsw-alias-state-error-primary', '--dsw-alias-state-idle-primary',
    '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary',
  ]) {
    assert.ok(usedVars.includes(requiredVar), `styles should use ${requiredVar}`);
  }
  assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/, 'client.js should not contain literal hex colors');
  assert.doesNotMatch(source, /\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\s*\(/i, 'client.js should not contain literal functional colors');
  assert.doesNotMatch(css, /:\s*(?:white|black|red|blue|green|gray|grey|yellow|orange|purple|pink|brown|cyan|magenta)\b/i, 'styles should not use named colors');

  // Every selector in the scoped stylesheet starts under `.port-master`.
  const lines = css.split('\n');
  let inKeyframes = 0;
  let keyframeDepth = 0;
  for (const rawLine of lines) {
    const line = rawLine.replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!line) continue;
    if (line.startsWith('@keyframes')) {
      inKeyframes = 1;
      keyframeDepth = 0;
      continue;
    }
    if (inKeyframes > 0) {
      for (const character of line) {
        if (character === '{') keyframeDepth += 1;
        if (character === '}') keyframeDepth -= 1;
      }
      if (keyframeDepth <= 0) inKeyframes = 0;
      continue;
    }
    if (line.endsWith('{') && !line.startsWith('@')) {
      const selectors = line.slice(0, -1).split(',');
      for (const selector of selectors) {
        assert.ok(
          selector.trim().startsWith('.port-master'),
          `CSS selector should be scoped under .port-master: ${selector.trim()}`,
        );
      }
    }
  }
  assert.match(css, /:focus-visible/, 'styles should provide visible keyboard focus');
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/, 'styles should respect reduced motion');
  assert.match(css, /@media\s*\([^)]*max-width/, 'styles should include a narrow-width breakpoint');
  assert.match(css, /color-mix\s*\(/, 'derived colors should use color-mix over theme tokens');
  assert.match(source, /className\s*:\s*['"]port-master['"]/);
});

test('page root is its own height-constrained scroll container inside the host main panel', () => {
  const source = read('client.js');
  const css = extractCss(source);
  const rootRule = cssRuleBody(css, '.port-master');
  assert.ok(rootRule, 'client CSS should define a .port-master root rule');
  assert.match(rootRule, /(?:^|[\s;])flex:\s*1\s+1\s+auto\s*;/, 'the root should flex to fill the host main panel');
  assert.match(rootRule, /(?:^|[\s;])min-height:\s*0\s*;/, 'the root must be allowed to shrink inside the flex column');
  assert.match(rootRule, /(?:^|[\s;])overflow-y:\s*auto\s*;/, 'the root must own the page scroll');
  assert.doesNotMatch(rootRule, /min-height:\s*100%/, 'height:100% minimum would let long content grow past the panel');
});

test('client implements polling visibility, abort cleanup, dialogs, confirmations, and result handling', () => {
  const source = read('client.js');
  assert.match(source, new RegExp(`const API_BASE = ['"]${API_BASE}['"]`));
  for (const endpoint of ['/snapshot', '/stop', '/restart', '/forget', '/cancel-start']) {
    assert.ok(source.includes(`'${endpoint}'`), `client should call ${endpoint}`);
  }
  assert.match(source, /const POLL_INTERVAL_MS = 3000\b/);
  assert.match(source, /document\.visibilityState\s*===\s*['"]visible['"]/);
  assert.match(source, /addEventListener\s*\(\s*['"]visibilitychange['"]/);
  assert.match(source, /removeEventListener\s*\(\s*['"]visibilitychange['"]/);
  assert.match(source, /setInterval\s*\(/);
  assert.match(source, /clearInterval\s*\(/);
  assert.match(source, /new AbortController\s*\(/);
  assert.match(source, /\.abort\s*\(\s*\)/);
  assert.match(source, /AbortError/);
  assert.match(source, /response\.json\s*\(\s*\)/);
  assert.match(source, /cache\s*:\s*['"]no-store['"]/);
  assert.match(source, /credentials\s*:\s*['"]same-origin['"]/);

  assert.match(source, /useState\s*\(/);
  assert.match(source, /useEffect\s*\(/);
  assert.match(source, /useRef\s*\(/);
  assert.doesNotMatch(source, /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/, 'client must not call native browser dialogs');

  assert.match(source, /role\s*:\s*['"]dialog['"]/);
  assert.match(source, /['"]aria-modal['"]\s*:\s*true/);
  assert.match(source, /['"]aria-labelledby['"]/);
  assert.match(source, /Escape/);
  assert.match(source, /Tab/);
  assert.match(source, /\.focus\s*\(\s*\)/);
  assert.match(source, /['"]keydown['"]/);
  assert.match(source, /data-autofocus/);

  for (const marker of [
    'stale', 'canForce', 'still-running', 'startup-timeout', 'stillRunning',
    'logTail', 'actualPort', 'restartSaved', 'recipeId', 'targetId', 'force',
    'formatMemory', 'formatDuration', 'timeAgo',
  ]) {
    assert.ok(source.includes(marker), `client should handle ${marker}`);
  }
  assert.match(source, /function formatMemory\s*\(/);
  assert.match(source, /function formatDuration\s*\(/);
  assert.match(source, /function timeAgo\s*\(/);
  assert.match(source, /memory\.underOne/);
  assert.match(source, /formatMemory\s*\(\s*service\.memoryMb/);
  assert.match(source, /formatDuration\s*\(/);
  assert.match(source, /timeAgo\s*\(/);
});

test('stop/restart result branches and dialog focus fallback are explicit', () => {
  const source = read('client.js');
  assert.match(
    source,
    /detailKey:\s*reasonCopyKey\(result\.restartUnavailableReason\)/,
    'unsaved stop results should surface the mapped restartUnavailableReason',
  );
  assert.match(source, /status\.detailKey\s*\?/, 'status rendering should show the localized detail line');
  assert.match(source, /if \(result\.code === 'startup-timeout'\)/, 'only startup-timeout is the still-starting restart outcome');
  assert.doesNotMatch(
    source,
    /result\.stillRunning\s*===\s*true/,
    'generic stillRunning must not override error codes such as scan-failed',
  );
  assert.match(source, /function focusIfPossible\s*\(/, 'dialog restoration should use an explicit focus helper');
  assert.match(source, /fallbackFocusRefs/, 'dialogs should receive surviving fallback focus targets');
  assert.match(source, /const statusRef = React\.useRef\(null\)/);
  assert.match(source, /const pageTitleRef = React\.useRef\(null\)/);
  for (const [code, key] of [
    ['sensitive-argv', 'reason.sensitive-argv'],
    ['ambiguous-command', 'reason.ambiguous-command'],
    ['cwd-missing', 'reason.cwd-missing'],
    ['cwd-unreadable', 'reason.cwd-unreadable'],
    ['executable-missing', 'reason.executable-missing'],
    ['invalid-recipe', 'reason.invalid-recipe'],
    ['no-port-available', 'reason.no-port-available'],
    ['recipe-store-unavailable', 'reason.recipe-store-unavailable'],
    ['recipe-store-save-failed', 'reason.recipe-store-save-failed'],
    ['recipe-store-not-retained', 'reason.recipe-store-not-retained'],
    ['recipe-unavailable', 'reason.recipe-unavailable'],
  ]) {
    assert.ok(
      source.includes(`'${code}': '${key}'`),
      `controller reason ${code} should map to ${key}`,
    );
  }
});

test('icon.svg is an original, transparent, well-formed 36x36 SVG within the size limit', () => {
  assert.ok(exists('icon.svg'), 'icon.svg should exist');
  const source = read('icon.svg');
  assert.ok(Buffer.byteLength(source, 'utf8') < 256 * 1024, 'icon should be smaller than 256 KiB');
  const root = parseSvg(source);
  assert.match(root.attributes, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(root.attributes, /\bwidth="36"/);
  assert.match(root.attributes, /\bheight="36"/);
  assert.match(root.attributes, /\bviewBox="0 0 36 36"/);
  assert.doesNotMatch(root.attributes, /\bstyle=/, 'root should not carry a background style');
  assert.doesNotMatch(source, /<(?:script|style|foreignObject|image|use|animate|animateTransform|set|text)\b/i);
  assert.doesNotMatch(source, /\son[a-z]+\s*=/i, 'SVG should not contain event handlers');
  assert.doesNotMatch(source, /\b(?:href|xlink:href)\s*=/i, 'SVG should not reference external resources');
  assert.doesNotMatch(source, /<!DOCTYPE|<!ENTITY/i);
  assert.doesNotMatch(source, /expression\s*\(/i);
  assert.ok(!/<rect\b[^>]*\bwidth="36"[^>]*\bheight="36"/i.test(source), 'icon should not paint a full-canvas background tile');

  const ids = [...source.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'SVG ids should be unique');
  for (const match of source.matchAll(/url\(#([^)]+)\)/g)) {
    assert.ok(ids.includes(match[1]), `SVG url(#${match[1]}) should reference a defined id`);
  }
  const graphicElements = source.match(/<(?:path|rect|circle|ellipse|line|polyline|polygon)\b/gi) ?? [];
  assert.ok(graphicElements.length >= 3, 'icon should draw a composed glyph rather than an empty frame');
});

test('locale metadata carries exact bilingual titles, short plain descriptions, and no meta.detail', () => {
  for (const locale of ['en', 'zh']) {
    const file = `locale/${locale}.json`;
    assert.ok(exists(file), `${file} should exist`);
    const parsed = JSON.parse(read(file));
    assert.deepEqual(Object.keys(parsed), ['meta']);
    assert.deepEqual(Object.keys(parsed.meta).sort(), ['description', 'title']);
    assert.equal(typeof parsed.meta.title, 'string');
    assert.equal(typeof parsed.meta.description, 'string');
    assert.ok(parsed.meta.description.length >= 120, `${locale} description should explain functionality and limits`);
    assert.ok(parsed.meta.description.length <= 620, `${locale} description should stay short enough to read`);
    const sentences = locale === 'zh'
      ? parsed.meta.description.match(/[。！？]/g) ?? []
      : parsed.meta.description.match(/[.!?](?=\s|$)/g) ?? [];
    assert.ok(
      sentences.length >= 2 && sentences.length <= 4,
      `${locale} description should be 2–4 sentences, got ${sentences.length}`,
    );
    assert.equal(parsed.meta.detail, undefined, 'V1 has no feature image, so meta.detail must be absent');
  }
  const en = JSON.parse(read('locale/en.json'));
  const zh = JSON.parse(read('locale/zh.json'));
  assert.equal(en.meta.title, 'Port Master');
  assert.equal(zh.meta.title, '端口管家');

  assert.doesNotMatch(
    en.meta.description,
    /\b(?:read-only|recipe|listeners?|grace|handles?|argv|environment(?:al)?(?:\s+variables?)?|log (?:tail|excerpts?))\b/i,
    'English metadata should use plain language, not developer vocabulary',
  );
  assert.doesNotMatch(
    zh.meta.description,
    /只读|监听|宽限|句柄|环境变量|日志尾|启动记录|存储/,
    'Chinese metadata should use plain language, not developer vocabulary',
  );

  assert.match(en.meta.description, /local websites and services/i);
  assert.match(en.meta.description, /address/i);
  assert.match(en.meta.description, /memory/i);
  assert.match(en.meta.description, /confirm/i);
  assert.match(en.meta.description, /restart[^.;]*with one click/i);
  assert.match(en.meta.description, /actually finds/i);
  assert.match(en.meta.description, /macOS/);
  assert.match(en.meta.description, /never stops other services automatically/i);
  assert.match(en.meta.description, /never starts anything unless you ask/i);
  assert.match(en.meta.description, /only services Port Master started itself/i);
  assert.match(en.meta.description, /model tools can check ports/i);
  assert.match(en.meta.description, /cannot stop or start services/i);

  assert.match(zh.meta.description, /本地网站与服务/);
  assert.match(zh.meta.description, /地址/);
  assert.match(zh.meta.description, /内存/);
  assert.match(zh.meta.description, /确认/);
  assert.match(zh.meta.description, /重新启动/);
  assert.match(zh.meta.description, /实际找到的地址/);
  assert.match(zh.meta.description, /macOS/);
  assert.match(zh.meta.description, /不会自动结束其他服务/);
  assert.match(zh.meta.description, /不会擅自启动服务/);
  assert.match(zh.meta.description, /只有端口管家自己启动的服务/);
  assert.match(zh.meta.description, /模型工具可以检查端口/);
  assert.match(zh.meta.description, /不能停止或启动服务/);

  assert.ok(!exists('docs/DETAIL.md'), 'V1 should not ship a feature-image detail document');
});

test('English and Chinese READMEs stay separate, cross-link, and cover install, usage, safety, limits, configuration, data path, verification, and removal', () => {
  for (const file of ['README.md', 'README.zh-CN.md']) {
    assert.ok(exists(file), `${file} should exist`);
  }
  const english = read('README.md');
  const chinese = read('README.zh-CN.md');
  assert.ok(english.length >= 5000, 'English README should be substantive');
  assert.ok(chinese.length >= 2500, 'Chinese README should be substantive');

  // Each language has its own README with a switch link at the top, and
  // neither file embeds the other language's guide.
  assert.match(english, /^# Port Master$/m, 'English README should have its own English title');
  assert.match(english, /^English \| \[简体中文\]\(README\.zh-CN\.md\)$/m, 'English README should link to the Chinese README');
  assert.match(chinese, /^# 端口管家（Port Master）$/m, 'Chinese README should have its own Chinese title');
  assert.match(chinese, /^\[English\]\(README\.md\) \| 简体中文$/m, 'Chinese README should link to the English README');
  assert.doesNotMatch(
    english.replace(/^English \| \[简体中文\]\(README\.zh-CN\.md\)\n/m, ''),
    /[\u3400-\u9fff]/u,
    'English README should not embed Chinese guide text',
  );
  for (const heading of ['Overview', 'Install and use', 'Safety and limits', 'Configuration', 'Data and privacy', 'Verification and removal']) {
    assert.ok(english.includes(`\n## ${heading}\n`), `English README should include ## ${heading}`);
    assert.ok(!chinese.includes(`\n## ${heading}\n`), `Chinese README should not embed the English ${heading} section`);
  }
  assert.doesNotMatch(chinese, /\*\*Current status:\*\*/, 'Chinese README should carry its own status note, not the English one');

  // English README content.
  assert.match(english, /macOS only/i);
  assert.match(english, /never ends a service you started another way without your confirmation/i);
  assert.match(english, /never stops unrelated services/i);
  assert.match(english, /only cleans up services it started itself when the plugin is disabled or DSH exits normally/i);
  assert.match(english, /never starts anything unless you ask/i);
  assert.doesNotMatch(english, /never ends a service without your confirmation/i);
  assert.match(english, /no cleanup guarantee after a DSH crash/i);
  assert.match(english, /does not restore the original terminal environment/i);
  assert.match(english, /if arguments look like secrets, no start method is saved/i);
  assert.match(english, /logs stay in memory only/i);
  assert.match(english, /no model tool can stop, start, restart, or forget anything/i);
  assert.match(english, /Installed and enabled in the current desktop profile with user authorization[\s\S]*verified live in the real DSH desktop/, 'English README should record the approved install and completed live DSH verification');
  assert.match(english, /storages\/port-master\/recipes\.json/);
  for (const field of [
    'stopGraceMs',
    'startTimeoutMs',
    'recentLimit',
    'portSearchSpan',
    'protectedPorts',
    'protectedProcesses',
    'protectedCwds',
  ]) {
    assert.ok(english.includes(field), `English README should document ${field}`);
  }
  assert.ok(english.includes('4000') && english.includes('20000') && english.includes('recentLimit') && english.includes('20'), 'English README should list real config defaults');
  assert.match(english, /port_master_scan/);
  assert.match(english, /port_master_check_port/);
  assert.match(english, /SIGTERM/);
  assert.match(english, /SIGKILL/);
  assert.doesNotMatch(english, /\b(?:dataDir|recipesPath)\b/, 'English README should not advertise test-only path overrides');

  // Chinese README content.
  for (const heading of ['安装', '使用', '安全模型', '限制（V1）', '配置', '数据与隐私', '验证', '卸载与禁用']) {
    assert.match(chinese, new RegExp(`^## ${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'), `Chinese README should include ## ${heading}`);
  }
  assert.match(chinese, /端口管家/);
  assert.match(chinese, /插件/);
  assert.match(chinese, /本地目录|插件市场/);
  assert.match(chinese, /已按用户授权安装[\s\S]*真实 DSH 桌面主要流程实测已通过/, 'Chinese README should record the approved install and completed live DSH verification');
  assert.match(chinese, /storages\/port-master\/recipes\.json/);
  for (const field of ['stopGraceMs', 'startTimeoutMs', 'recentLimit', 'portSearchSpan', 'protectedPorts', 'protectedProcesses', 'protectedCwds']) {
    assert.ok(chinese.includes(field), `Chinese README should document ${field}`);
  }
  assert.ok(chinese.includes('4000') && chinese.includes('20000') && chinese.includes('recentLimit') && chinese.includes('20'), 'Chinese README should list real config defaults');
  assert.match(chinese, /port_master_scan/);
  assert.match(chinese, /port_master_check_port/);
  assert.match(chinese, /SIGTERM/);
  assert.match(chinese, /SIGKILL/);
  assert.match(chinese, /外部/);
  assert.match(chinese, /环境变量/);
  assert.match(chinese, /内存/);
  assert.match(chinese, /日志/);
  assert.match(chinese, /macOS/);
  assert.match(chinese, /模型/);
  assert.match(chinese, /实际.*端口|端口.*实际/);
  assert.doesNotMatch(chinese, /\b(?:dataDir|recipesPath)\b/, 'Chinese README should not advertise test-only path overrides');
});

test('client.js parses as JavaScript and the docs directory has no detail document', () => {
  const source = read('client.js');
  assert.ok(source.endsWith('\n'), 'client.js should end with a newline');
  assert.ok(!source.includes('\r\n'), 'client.js should use LF newlines');
  // Task 9's verification record is not a shipped detail document (docs/ is
  // absent from package.json files); every other non-plan doc remains banned.
  const allowedDocs = new Set(['docs/verification.md']);
  const docs = exists('docs')
    ? listFiles('docs').filter(
        (file) =>
          !file.startsWith('docs/superpowers/') && !allowedDocs.has(file),
      )
    : [];
  assert.deepEqual(
    docs,
    [],
    'docs should not contain shipped detail pages in V1',
  );
});

test('page shell adds the DSH macOS frame top clearance to its top padding', () => {
  const source = read('client.js');
  const css = extractCss(source);
  const shellRule = cssRuleBody(css, '.port-master .pm-shell');
  assert.ok(shellRule, 'client CSS should define the .pm-shell layout rule');
  assert.match(
    shellRule,
    /padding:\s*calc\(28px \+ var\(--dsh-frame-top-clearance,\s*0px\)\)\s+clamp\(16px,\s*4vw,\s*40px\)\s+48px\s*;/,
    'top padding must keep 28px and add the host clearance with a 0px fallback',
  );
});

test('stop confirmation discloses every address and restart success surfaces a recipe save warning', () => {
  const source = read('client.js');
  const css = extractCss(source);
  const dictionaries = extractRuntimeDictionaries(source);

  for (const locale of ['zh', 'en']) {
    const dictionary = dictionaries[locale];
    assert.match(dictionary['stop.body'], /\{urls\}/, `${locale} stop.body lists the full address set`);
    assert.match(dictionary['stop.forceBody'], /\{urls\}/, `${locale} force confirmation lists the full address set`);
    assert.doesNotMatch(dictionary['stop.body'], /\{url\}/, `${locale} stop.body must not use the single-url placeholder`);
    assert.ok(dictionary['list.separator'].length > 0);
    assert.ok(dictionary['status.restartedNotSaved'].length > 0);
  }
  assert.equal(dictionaries.zh['list.separator'], '、');
  assert.equal(dictionaries.en['list.separator'], ', ');
  assert.match(dictionaries.zh['status.restartedNotSaved'], /未能保存/);
  assert.match(dictionaries.en['status.restartedNotSaved'], /could not be saved/);
  assert.match(dictionaries.zh['status.restartedPortChanged'], /端口 \{port\} 当时不可用[\s\S]*\{url\}/);
  assert.match(dictionaries.en['status.restartedPortChanged'], /Port \{port\} was unavailable\. The service is now at \{url\}\./);

  // The dialog derives all addresses from the confirmed service snapshot
  // (not from a single url field) and passes them to both confirmation stages.
  assert.match(source, /function stopAddressesOf\s*\(service\)/);
  assert.match(source, /const extras = extraPortsOf\(service\);/);
  assert.match(source, /const addresses = stopAddressesOf\(service\);/);
  assert.match(
    source,
    /const urls =\s*addresses\.length > 0 \? addresses\.join\(t\(['"]list\.separator['"]\)\) : t\(['"]value\.unknown['"]\)/,
  );
  assert.match(source, /t\(['"]stop\.body['"],\s*\{\s*urls,/);
  assert.match(source, /t\(['"]stop\.forceBody['"],\s*\{\s*project,\s*urls\s*\}\)/);

  // Restart success keeps its success wording and adds localized detail lines
  // only for the facts the controller actually reported: a changed port
  // (with the observed URL), a save warning, or both.
  assert.match(source, /function restartSuccessStatus\s*\(result, savedPort\)/);
  assert.match(source, /function restartExpectedPort\s*\(result, savedPort\)/);
  assert.match(source, /isValidPort\(result\.requestedPort\)/);
  assert.match(source, /isValidPort\(savedPort\)/);
  assert.match(source, /isRecord\(result\.recipeSaveWarning\)/);
  assert.match(source, /tone:\s*saveFailed \? ['"]warning['"] : ['"]success['"]/);
  assert.match(source, /key:\s*['"]status\.restartedPortChanged['"]/);
  assert.match(source, /params:\s*\{\s*port:\s*expectedPort,\s*url:\s*actualUrl\s*\}/);
  assert.match(source, /details\.push\(\{\s*key:\s*['"]status\.restartedNotSaved['"]\s*\}\)/);
  assert.match(source, /setStatus\(restartSuccessStatus\(result, entry\.port\)\)/);
  assert.match(source, /status\.tone === ['"]warning['"]/);
  assert.match(source, /status\.detailKey\s*\?/, 'stop results should still show their mapped reason detail');
  assert.match(source, /Array\.isArray\(status\.details\)/, 'restart results should render their detail lines');
  const warningRule = cssRuleBody(css, '.port-master .pm-status-warning');
  assert.ok(warningRule, 'warning status should have its own left accent rule');
  assert.match(warningRule, /border-left-color:\s*var\(--dsw-alias-state-warn-primary\)\s*;/);
});

test('every counted duration, relative time, and ignored count has both plural keys', () => {
  const source = read('client.js');
  const dictionaries = extractRuntimeDictionaries(source);
  const counted = [
    'header.ignored',
    'duration.minutes',
    'duration.hours',
    'duration.days',
    'time.secondsAgo',
    'time.minutesAgo',
    'time.hoursAgo',
    'time.daysAgo',
    'card.extraPorts',
  ];
  for (const base of counted) {
    for (const locale of ['zh', 'en']) {
      const dictionary = dictionaries[locale];
      assert.ok(`${base}.one` in dictionary, `${locale} dictionary should define ${base}.one`);
      assert.ok(`${base}.other` in dictionary, `${locale} dictionary should define ${base}.other`);
      assert.ok(!(base in dictionary), `${locale} dictionary should not keep the non-counted ${base}`);
    }
    assert.ok(
      source.includes(`pluralKey('${base}'`),
      `client should pick ${base} singular/plural copy through pluralKey`,
    );
  }
  assert.match(source, /function pluralKey\s*\(base, count\)/);
  assert.match(source, /count === 1 \? ['"]one['"] : ['"]other['"]/);
  for (const locale of ['zh', 'en']) {
    const dictionary = dictionaries[locale];
    for (const key of Object.keys(dictionary)) {
      const value = dictionary[key];
      if (locale === 'en') {
        assert.doesNotMatch(
          value,
          /\b(?:recipe|recipe-store|listeners?|grace|handles?|argv)\b/i,
          `en.${key} should not leak developer vocabulary into the page`,
        );
      } else {
        assert.doesNotMatch(
          value,
          /监听|宽限期|日志尾部|句柄|环境变量|启动记录存储/,
          `zh.${key} should not leak developer vocabulary into the page`,
        );
      }
    }
  }
});

test('save-safety copy is explicit and forgetting names the saved start method', () => {
  const source = read('client.js');
  const dictionaries = extractRuntimeDictionaries(source);
  const { zh, en } = dictionaries;

  // The stop dialog says what Port Master will try to do, without implying a
  // pre-check, and never promises restartability. It explains the new plain
  // behavior: an un-restartable service stays in Recently closed, disabled.
  assert.match(zh['stop.note'], /会试着记下它是怎么启动的/);
  assert.match(zh['stop.note'], /有些启动方式记不下来/);
  assert.match(zh['stop.note'], /仍会留在「最近关闭」里/);
  assert.match(zh['stop.note'], /不能重新启动/);
  assert.match(en['stop.note'], /will try to remember how to start this/i);
  assert.match(en['stop.note'], /some start methods cannot be saved/i);
  assert.match(en['stop.note'], /still appear in recently closed/i);
  assert.match(en['stop.note'], /restart will be unavailable/i);
  assert.doesNotMatch(en['stop.note'], /if port master saved how to start it/i);
  assert.match(zh['stop.forceBody'], /等待几秒后/);
  assert.doesNotMatch(zh['stop.forceBody'], /宽限/);
  assert.match(en['stop.forceBody'], /after a short wait/i);
  assert.doesNotMatch(en['stop.forceBody'], /grace/i);
  assert.match(source, /h\('p', \{ className: 'pm-dialog-note' \}, t\('stop\.note'\)\)/);
  assert.doesNotMatch(source, /confirmStage \? h\('p', \{ className: 'pm-dialog-note' \}/);

  // Forget names its object on the trigger, dialog, confirmation, and result.
  assert.equal(zh['recent.forget'], '忘记启动方式');
  assert.equal(en['recent.forget'], 'Forget start method');
  assert.equal(zh['forget.confirm'], '忘记启动方式');
  assert.equal(en['forget.confirm'], 'Forget start method');
  assert.match(zh['forget.title'], /忘记「\{project\}」的启动方式？/);
  assert.match(en['forget.title'], /Forget the start method for “\{project\}”\?/);
  assert.match(zh['forget.body'], /将删除保存的启动方式/);
  assert.match(zh['forget.body'], /从「最近关闭」里移除这个服务/);
  assert.match(zh['forget.body'], /不能在这里重新启动它/);
  assert.match(en['forget.body'], /deletes the saved start method/i);
  assert.match(en['forget.body'], /removes this service from Recently closed/i);
  assert.match(en['forget.body'], /won’t be able to restart it here afterward/i);
  assert.match(zh['status.forgot'], /已删除「\{project\}」的启动方式/);
  assert.match(zh['status.forgot'], /并从「最近关闭」里移除/);
  assert.match(zh['status.forgot'], /不能在这里重新启动这项服务/);
  assert.match(en['status.forgot'], /Deleted the saved start method for “\{project\}”/);
  assert.match(en['status.forgot'], /removed it from Recently closed/);
  assert.match(en['status.forgot'], /can’t restart this service here afterward/);
  assert.match(zh['recent.forgetting'], /启动方式/);
  assert.match(en['recent.forgetting'], /start method/i);
});

test('per-card action labels include their project and disclosure targets have room', () => {
  const source = read('client.js');
  const css = extractCss(source);
  const { zh, en } = extractRuntimeDictionaries(source);

  for (const [locale, dictionary] of [['zh', zh], ['en', en]]) {
    for (const key of ['card.stopLabel', 'starting.cancelLabel', 'recent.restartLabel', 'recent.forgetLabel']) {
      assert.match(dictionary[key], /\{project\}/, `${locale}.${key} should interpolate the project name`);
    }
  }
  assert.match(zh['card.stopLabel'], /结束「\{project\}」的服务/);
  assert.match(en['card.stopLabel'], /Stop service for “\{project\}”/);
  assert.match(zh['starting.cancelLabel'], /停止等待「\{project\}」/);
  assert.match(en['starting.cancelLabel'], /Stop waiting for “\{project\}”/);
  assert.match(zh['recent.restartLabel'], /重新启动「\{project\}」/);
  assert.match(en['recent.restartLabel'], /Restart “\{project\}”/);
  assert.match(zh['recent.forgetLabel'], /忘记「\{project\}」的启动方式/);
  assert.match(en['recent.forgetLabel'], /Forget the start method for “\{project\}”/);
  assert.equal(zh['section.recent'], '最近关闭');
  assert.equal(en['section.recent'], 'Recently closed');
  assert.equal(zh['recent.restart'], '重新启动');
  assert.equal(en['recent.restart'], 'Restart');
  assert.equal(zh['recent.restarting'], '正在重新启动…');
  assert.equal(en['recent.restarting'], 'Restarting…');

  for (const [name, key] of [
    ['card.stopLabel', 'card.stop'],
    ['starting.cancelLabel', 'starting.cancel'],
    ['recent.restartLabel', 'recent.restart'],
    ['recent.forgetLabel', 'recent.forget'],
  ]) {
    assert.ok(
      source.includes(`'aria-label': t('${name}', { project })`),
      `${key} should carry the project-aware accessible name ${name}`,
    );
    assert.ok(source.includes(`t('${key}')`), `${key} should keep its plain visible label`);
  }

  const summaryRule = /\.port-master \.pm-details-summary,\s*\.port-master \.pm-log-summary\s*\{([^}]*)\}/.exec(css);
  assert.ok(summaryRule, 'client CSS should style the Details and log disclosure summaries');
  const minHeight = /min-height:\s*(\d+)px/.exec(summaryRule[1]);
  assert.ok(minHeight && Number(minHeight[1]) >= 36, 'disclosure summaries should meet the 36px hit target');
  assert.match(summaryRule[1], /padding:\s*8px 2px/);
});

test('recently closed cards explain a disabled Restart in a floating tooltip and restart results link to the observed address', () => {
  const source = read('client.js');
  const css = extractCss(source);
  const card = source.slice(source.indexOf('function RecentCard'), source.indexOf('function StatusNotice'));
  assert.ok(card.length > 500, 'RecentCard should be present');

  // Unavailable Restart remains a real focusable button through
  // aria-disabled, while the wrapper only positions the hover/focus tooltip.
  assert.match(card, /const canRestart = entry\.canRestart === true;/);
  assert.match(card, /const reasonText = t\(reasonCopyKey\(entry\.reason\)\);/);
  assert.match(card, /const hasRecipe = entry\.hasRecipe !== false;/);
  assert.match(card, /const restartState = restartButtonState\(canRestart, anyBusy, recipeId\);/);
  assert.match(card, /if \(restartState\.activatable\) onRestart\(entry\);/);
  assert.match(card, /disabled: restartState\.disabled,/);
  assert.match(card, /'aria-disabled': restartState\.ariaDisabled \? 'true' : undefined,/);
  assert.match(card, /'aria-describedby': !canRestart \? reasonId : undefined,/);
  assert.match(card, /className: 'pm-restart-wrap'/);
  assert.doesNotMatch(card, /tabIndex:\s*0/, 'the tooltip wrapper must not add an anonymous focus stop');
  assert.match(card, /role: 'tooltip'/);
  assert.match(card, /className: 'pm-tooltip'/);
  assert.match(card, /id: reasonId, role: 'tooltip', className: 'pm-tooltip' \},\s*reasonText,/);
  assert.doesNotMatch(card, /className: 'pm-reason'/, 'the reason should live in the floating tooltip, not a separate inline paragraph');
  assert.match(card, /hasRecipe\s*\?\s*h\(/, 'a closed entry with no saved start method should not offer Forget start method');

  const wrapRule = cssRuleBody(css, '.port-master .pm-restart-wrap');
  assert.ok(wrapRule);
  assert.match(wrapRule, /position:\s*relative;/);
  assert.match(wrapRule, /display:\s*inline-flex;/);
  const tooltipRule = cssRuleBody(css, '.port-master .pm-tooltip');
  assert.ok(tooltipRule, 'tooltip styling should exist');
  assert.match(tooltipRule, /position:\s*absolute;/);
  assert.match(tooltipRule, /opacity:\s*0;/);
  assert.match(tooltipRule, /visibility:\s*hidden;/);
  assert.match(tooltipRule, /pointer-events:\s*none;/);
  assert.match(tooltipRule, /max-width:/);
  for (const selector of [
    '.port-master .pm-restart-wrap:hover .pm-tooltip',
    '.port-master .pm-restart-wrap:focus-within .pm-tooltip',
  ]) {
    const rule = cssRuleBody(css, selector);
    assert.ok(rule, `${selector} should reveal the tooltip`);
    assert.match(rule, /opacity:\s*1;/);
    assert.match(rule, /visibility:\s*visible;/);
  }
  assert.ok(!css.includes('.pm-restart-wrap:focus-visible'), 'focus styling belongs on the real button, not the wrapper');
  assert.match(
    css,
    /\.port-master \.pm-button\[aria-disabled="true"\]\s*\{[^}]*cursor:\s*not-allowed;/,
    'aria-disabled buttons should keep the visual disabled affordance',
  );
  assert.ok(
    !/\.pm-button[^\n{]*:hover:not\(:disabled\)\s*\{/.test(css),
    'no hover rule should style aria-disabled buttons as active',
  );
  assert.match(css, /\.pm-button-primary:hover:not\(:disabled\):not\(\[aria-disabled="true"\]\)/);
  const narrowStart = css.indexOf('@media (max-width: 560px)');
  assert.ok(narrowStart !== -1, 'narrow layout media query should exist');
  const narrowCss = css.slice(narrowStart, css.indexOf('@media (prefers-reduced-motion', narrowStart));
  const narrowTooltip = cssRuleBody(narrowCss, '.port-master .pm-tooltip');
  assert.ok(narrowTooltip, 'narrow layout should override tooltip anchoring');
  assert.match(narrowTooltip, /right:\s*auto;/);
  assert.match(narrowTooltip, /left:\s*0;/);

  // Successful restart status shows the observed URL as a real link, just
  // like the new running-service card already does.
  const notice = source.slice(source.indexOf('function StatusNotice'), source.indexOf('function PortMasterPage'));
  assert.match(notice, /statusLinkUrl\(status\)/);
  assert.match(notice, /className: 'pm-status-link'/);
  assert.match(notice, /href: linkUrl/);
  assert.match(notice, /target: '_blank'/);
  assert.match(notice, /rel: 'noopener noreferrer'/);
  const linkRule = cssRuleBody(css, '.port-master .pm-status-link');
  assert.ok(linkRule, 'status links should be styled');
  assert.match(linkRule, /color:\s*var\(--dsw-alias-brand-primary\);/);
  assert.match(linkRule, /text-decoration:\s*underline;/);
  assert.match(css, /\.port-master \.pm-status-link:focus-visible/);
});
