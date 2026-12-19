import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BoardStore, getBoardStore, sweepOwnedBoards } from '../src/tools/board-store.js';
import { getProjectStatePath, getProjectStateDir, ensureDirFor } from '../src/runtime/paths.js';

const project = t => {
  let cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-board-'));
  let file = getProjectStatePath(cwd, 'board-state.json');
  ensureDirFor(file);
  t.after(() => {
    fs.rmSync(getProjectStateDir(cwd), { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, file };
};

describe('board store', () => {
  it('preserves both writers, status and parent edge across interleaved updates', t => {
    let { cwd } = project(t);
    let parent = getBoardStore(cwd);
    let child = new BoardStore(cwd);
    parent.addNode({ id: 'parent' });
    child.addNode({ id: 'child', parentId: 'parent' });
    parent.updateNodeStatus('parent', { status: 'done' });
    child.addEdge({ from: 'parent', to: 'child' });

    for (let store of [parent, child]) {
      let { nodes, edges } = store.getSnapshot();
      assert.deepEqual(nodes.map(node => [node.id, node.status]), [
        ['parent', 'done'],
        ['child', 'queued'],
      ]);
      assert.deepEqual(edges, [{ id: 'parent-child', from: 'parent', to: 'child' }]);
    }
  });

  it('sweeps on first use and closes only tasks owned by this server across projects', t => {
    let { cwd, file } = project(t);
    let host = os.hostname();
    let nodes = [
      { id: 'old', status: 'running', owner: { pid: 999_999_991, host } },
      { id: 'unknown', status: 'queued' },
      { id: 'prior', status: 'running', owner: { pid: process.pid, host } },
    ];
    let edges = [{ id: 'edge', from: 'old', to: 'unknown' }];
    fs.writeFileSync(file, JSON.stringify({ nodes, edges }));
    let first = getBoardStore(cwd);
    let second = getBoardStore(project(t).cwd);
    assert.equal(first.getSnapshot().nodes[0].status, 'error');
    first.addNode({ id: 'first', status: 'running' });
    second.addNode({ id: 'second' });
    sweepOwnedBoards('shutdown');

    let snapshot = first.getSnapshot();
    assert.deepEqual(snapshot.edges, edges);
    assert.deepEqual(snapshot.nodes.map(node => node.status), ['error', 'queued', 'running', 'error']);
    assert.equal(snapshot.nodes[3].error, 'shutdown');
    assert.equal(second.getSnapshot().nodes[0].error, 'shutdown');
  });

  it('rejects damaged or malformed state without replacing the original bytes', t => {
    let { cwd, file } = project(t);
    let store = getBoardStore(cwd);
    for (let raw of ['{"nodes":[', '{"nodes":{}}', '{"nodes":[null],"edges":[]}']) {
      fs.writeFileSync(file, raw);
      assert.throws(() => store.getSnapshot(), /does not parse|invalid nodes or edges/);
      assert.throws(() => store.addNode({ id: 'other' }), /does not parse|invalid nodes or edges/);
      assert.equal(fs.readFileSync(file, 'utf8'), raw);
    }
  });
});
