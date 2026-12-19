import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { createSafeJsonFile } from '../isolation/safe-json-file.js';
import { CorruptStateError } from '../isolation/state-file.js';
import { getProjectStatePath } from '../runtime/paths.js';

const OWNER = { pid: process.pid, host: os.hostname(), generation: randomUUID() };
const emptyBoard = () => ({ nodes: [], edges: [] });

const checkBoard = (board, file) => {
  if (!Array.isArray(board?.nodes) || !board.nodes.every(node => node?.id)
    || !Array.isArray(board.edges) || !board.edges.every(edge => edge?.from && edge.to)) {
    throw new CorruptStateError(file, 'delegation board', 'invalid nodes or edges');
  }
  return board;
};

const addEdge = (board, edge) => {
  if (!edge?.from || !edge.to) return;
  let id = String(edge.id || `${edge.from}-${edge.to}`);
  if (board.edges.some(item => String(item.id) === id)) return;
  board.edges.push({ id, from: String(edge.from), to: String(edge.to) });
};

const pidAlive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};

const shouldRecover = (owner, scope, isAlive) => {
  if (owner?.host !== OWNER.host || !Number.isInteger(owner.pid) || owner.pid < 1) return false;
  if (scope === 'self') {
    return owner.pid === OWNER.pid && owner.generation === OWNER.generation;
  }
  return scope === 'dead' && owner.pid !== OWNER.pid && isAlive(owner.pid) === false;
};

export class BoardStore {
  #storage;

  constructor(workdir) {
    if (!workdir) throw new Error('Supply the project directory when opening a delegation board.');
    this.#storage = createSafeJsonFile({
      file: getProjectStatePath(workdir, 'board-state.json'),
    });
  }

  #update(mutate) {
    return this.#storage.update(board => mutate(checkBoard(board, this.#storage.file)), {
      fallback: emptyBoard,
    });
  }

  getSnapshot() {
    let { exists, value } = this.#storage.read();
    return exists ? checkBoard(value, this.#storage.file) : emptyBoard();
  }

  addNode(node) {
    if (!node?.id) return;
    let id = String(node.id);
    this.#update(board => {
      if (board.nodes.some(item => String(item.id) === id)) return;
      board.nodes.push({
        id,
        parentId: node.parentId,
        chatId: node.chatId,
        agentSlug: node.agentSlug || 'unknown',
        icon: node.icon || 'smart_toy',
        color: node.color || '#666',
        description: node.description || '',
        status: node.status || 'queued',
        createdAt: node.createdAt || new Date().toISOString(),
        startedAt: node.startedAt,
        completedAt: node.completedAt,
        cost: node.cost || 0,
        tokens: node.tokens || 0,
        owner: node.owner ?? OWNER,
      });
      if (node.parentId) addEdge(board, { from: node.parentId, to: id });
    });
  }

  updateNodeStatus(id, updates) {
    this.#update(board => {
      let node = board.nodes.find(item => String(item.id) === String(id));
      if (!node) return;
      if (updates.status) node.status = updates.status;
      if (updates.startedAt) node.startedAt = updates.startedAt;
      if (updates.completedAt) node.completedAt = updates.completedAt;
      if (typeof updates.cost === 'number') node.cost = updates.cost;
      if (typeof updates.tokens === 'number') node.tokens = updates.tokens;
    });
  }

  addEdge(edge) {
    this.#update(board => addEdge(board, edge));
  }

  clear() {
    this.#update(board => Object.assign(board, emptyBoard()));
  }

  sweepStaleRunning(reason = 'stale running task after server restart', options = {}) {
    if (!this.#storage.read().exists) return 0;
    let { scope = 'dead', isAlive = pidAlive } = options;
    return this.#update(board => {
      let now = new Date().toISOString();
      let changed = 0;
      for (let node of board.nodes) {
        if (node.status !== 'running' && node.status !== 'queued') continue;
        if (!shouldRecover(node.owner, scope, isAlive)) continue;
        node.status = 'error';
        node.completedAt = now;
        node.error = reason;
        changed++;
      }
      return changed;
    });
  }
}

/** @type {Map<string, BoardStore>} */
const stores = new Map();

/**
 * @param {string} [cwd]
 * @returns {BoardStore}
 */
export function getBoardStore(cwd = process.cwd()) {
  let file = getProjectStatePath(cwd, 'board-state.json');
  if (!stores.has(file)) {
    let store = new BoardStore(cwd);
    store.sweepStaleRunning();
    stores.set(file, store);
  }
  return stores.get(file);
}

/**
 * @param {string} reason
 * @returns {void}
 */
export function sweepOwnedBoards(reason) {
  let errors = [];
  for (let store of stores.values()) {
    try {
      store.sweepStaleRunning(reason, { scope: 'self' });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Review the affected delegation boards.');
}
