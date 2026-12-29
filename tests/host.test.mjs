import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { apply } from '../index.js';

function setup() {
  const base = join(tmpdir(), `wwt-host-test-${process.pid}-${Date.now()}`);
  const ws = join(base, 'ws');
  const target = join(base, 'ws-wt', 't1');
  mkdirSync(join(ws, '.west'), { recursive: true });
  mkdirSync(join(target, '.west'), { recursive: true });
  const config = '[manifest]\npath = manifest\nfile = west.yml\n';
  writeFileSync(join(ws, '.west', 'config'), config);
  writeFileSync(join(ws, '.west', 'worktrees.json'), JSON.stringify({
    version: 1,
    worktrees: { t1: { slug: 't1', path: target, branch: 'wt/t1', repos: [] } },
  }));
  writeFileSync(join(target, '.west', 'config'), config);
  writeFileSync(join(target, '.west', 'wt-source.json'), JSON.stringify({ workspace: ws }));

  const state = { running: true };
  const sessions = new Map([
    ['exec', ws],
    ['worker', join(target, 'sub')],
  ]);
  let tool = null;
  let handler = null;
  const ctx = {
    effect(callback) { return callback(); },
    tools: { register(value) { tool = value; return () => {}; } },
    webServer: { register(route) { handler = route.handler; return () => {}; } },
    workingDirectory: { get(session) { return sessions.get(session.id); } },
    agents: {
      list() { return [{ session: { id: 'worker' } }]; },
      turnBoundaryOf() { return { openTurnStartSeq: state.running ? 1 : null }; },
    },
    workspaceRegistry: {
      list() { return [{ defaultEnvironmentId: 'env' }]; },
      environments: { mainDirectory() { return ws; } },
    },
  };
  apply(ctx, {});

  function call(method, url, body) {
    return new Promise((resolve, reject) => {
      const req = new EventEmitter();
      req.method = method;
      req.url = url;
      req.headers = { host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234' };
      req.destroy = () => {};
      const res = {
        status: 0,
        writeHead(status) { this.status = status; },
        end(text) { resolve({ status: this.status, body: JSON.parse(text) }); },
      };
      try {
        handler(req, res).catch(reject);
      } catch (error) {
        reject(error);
        return;
      }
      if (body !== undefined) {
        process.nextTick(() => {
          req.emit('data', Buffer.from(JSON.stringify(body)));
          req.emit('end');
        });
      }
    });
  }

  return { base, ws, target, state, call, tool, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('host reports running and live sessions for a worktree', async (t) => {
  const h = setup();
  t.after(h.cleanup);
  const url = '/west-worktree/api?path=' + encodeURIComponent(h.target);

  const running = await h.call('GET', url);
  assert.equal(running.status, 200);
  assert.equal(running.body.worktree.activeSessions, 1);
  assert.equal(running.body.worktree.liveSessions, 1);

  h.state.running = false;
  const idle = await h.call('GET', url);
  assert.equal(idle.body.worktree.activeSessions, 0);
  assert.equal(idle.body.worktree.liveSessions, 1);
});

test('host refuses removal through the API while a session is running', async (t) => {
  const h = setup();
  t.after(h.cleanup);

  const result = await h.call('POST', '/west-worktree/api', {
    action: 'remove', slug: 't1', workspace: h.target,
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.activeSessions, 1);
  assert.match(result.body.error, /still running/);
});

test('host refuses removal through the agent tool while a session is running', async (t) => {
  const h = setup();
  t.after(h.cleanup);

  await assert.rejects(
    () => h.tool.execute({ action: 'remove', slug: 't1' }, { agent: { session: { id: 'exec' } } }),
    /still running/,
  );
});

test('overview lists registered worktrees with status and active sessions', async (t) => {
  const h = setup();
  t.after(h.cleanup);

  const result = await h.call('GET', '/west-worktree/api?overview=1&path=' + encodeURIComponent(h.target));

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  const source = result.body.sources.find(
    (item) => item.workspace.toLowerCase() === h.ws.toLowerCase(),
  );
  assert.ok(source);
  const worktree = source.worktrees.find((item) => item.slug === 't1');
  assert.ok(worktree);
  assert.equal(worktree.state, 'ok');
  assert.equal(worktree.repos, 0);
  assert.equal(worktree.activeSessions, 1);
});

test('open-directory refuses an unknown worktree', async (t) => {
  const h = setup();
  t.after(h.cleanup);

  const result = await h.call('POST', '/west-worktree/api', {
    action: 'open-directory', slug: 'missing', workspace: h.ws,
  });

  assert.equal(result.status, 404);
  assert.equal(result.body.ok, false);
});
