import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ancestorChain,
  childrenIndex,
  descendantPids,
} from '../src/process-tree.js';

// The tree helpers only need pid/ppid; process records carry much more in
// production, so keep these synthetic rows minimal.
const row = (pid, ppid) => ({ pid, ppid });

test('childrenIndex maps present parents to direct children in input order', () => {
  const index = childrenIndex([
    row(1, 0),
    row(10, 1),
    row(11, 1),
    row(12, 10),
    row(13, 999),
    row(14, 10),
    row(10, 1),
  ]);

  assert.deepEqual([...index.keys()].sort((a, b) => a - b), [1, 10]);
  assert.deepEqual(index.get(1), [10, 11]);
  assert.deepEqual(index.get(10), [12, 14]);
  assert.equal(index.has(999), false);
  assert.equal(index.has(12), false);
});

test('childrenIndex ignores malformed rows, self-parenting, and non-positive pids', () => {
  const index = childrenIndex([
    null,
    { pid: 0, ppid: 1 },
    { pid: 1, ppid: 0 },
    { pid: 20, ppid: 20 },
    { pid: 21, ppid: 20 },
    { pid: '22', ppid: 1 },
    { pid: 23, ppid: '1' },
    { pid: 24, ppid: 1 },
  ]);

  assert.deepEqual(index.get(20), [21]);
  assert.equal(index.get(20).includes(20), false);
  assert.deepEqual(index.get(1), [24]);
  assert.equal(index.has(0), false);
});

test('descendantPids returns every descendant once in breadth-first order', () => {
  const processes = [
    row(1, 0),
    row(10, 1),
    row(11, 1),
    row(12, 10),
    row(13, 10),
    row(14, 12),
    row(15, 11),
  ];

  assert.deepEqual(descendantPids(1, processes), [10, 11, 12, 13, 15, 14]);
  assert.deepEqual(descendantPids(10, processes), [12, 13, 14]);
  assert.deepEqual(descendantPids(14, processes), []);
  assert.deepEqual(descendantPids(99, processes), []);
});

test('descendantPids never returns the root or loops on parent cycles', () => {
  const processes = [row(1, 0), row(2, 1), row(3, 2), row(1, 3)];

  const first = descendantPids(1, processes);
  assert.deepEqual(first, [2, 3]);
  assert.equal(first.includes(1), false);
  assert.deepEqual(descendantPids(2, processes), [3, 1]);
});

test('ancestorChain lists present parents nearest-first and stops at missing pids', () => {
  const processes = [row(20, 10), row(10, 1), row(1, 0), row(30, 25)];

  assert.deepEqual(ancestorChain(20, processes), [10, 1]);
  assert.deepEqual(ancestorChain(10, processes), [1]);
  assert.deepEqual(ancestorChain(1, processes), []);
  assert.deepEqual(ancestorChain(30, processes), []);
  assert.deepEqual(ancestorChain(99, processes), []);
});

test('ancestorChain is cycle-safe and excludes the starting pid', () => {
  const processes = [row(1, 2), row(2, 3), row(3, 1)];

  assert.deepEqual(ancestorChain(1, processes), [2, 3]);
  assert.deepEqual(ancestorChain(2, processes), [3, 1]);
  assert.deepEqual(ancestorChain(3, processes), [1, 2]);
  assert.deepEqual(ancestorChain(5, [row(5, 5)]), []);
});

test('the tree helpers tolerate empty and non-array input', () => {
  assert.equal(childrenIndex([]).size, 0);
  assert.deepEqual(descendantPids(1, []), []);
  assert.deepEqual(ancestorChain(1, []), []);
  assert.equal(childrenIndex(null).size, 0);
  assert.deepEqual(ancestorChain(1, undefined), []);
});
