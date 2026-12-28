/**
 * Host half of the west-worktree plugin.
 *
 * Registers:
 *  - the agent tool `west_worktree` (create / list / remove) over the west workspace
 *    that contains the calling Session's directory, backed by `cli/west_wt.py`;
 *  - the same-origin JSON endpoint `/west-worktree/api` used by the workspace menu dialog.
 *
 * Nothing is configured by hand: the source workspace is detected from the directory
 * that holds `.west/config`, and new worktrees go to `<source>-wt/<slug>` next to it.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';

const SELF = dirname(fileURLToPath(import.meta.url));
const CLI = join(SELF, 'cli', 'west_wt.py');
const API_PATH = '/west-worktree/api';
const BODY_LIMIT = 16 * 1024;
const CLI_TIMEOUT_MS = 20 * 60 * 1000;

export const name = 'west-worktree';
export const inject = ['tools', 'webServer', 'workingDirectory', 'workspaceRegistry'];

/** Find the nearest directory at or above `start` that holds `.west/config`. */
function findWestTop(start) {
  try {
    let dir = resolve(String(start || ''));
    if (!statSync(dir).isDirectory()) dir = dirname(dir);
    for (;;) {
      if (existsSync(join(dir, '.west', 'config'))) return dir;
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

/** The workspace that owns the registry: the source of a derived worktree, else the top itself. */
function registryOwner(top) {
  try {
    const marker = join(top, '.west', 'wt-source.json');
    if (existsSync(marker)) {
      const data = JSON.parse(readFileSync(marker, 'utf8'));
      if (data && typeof data.workspace === 'string' && existsSync(join(data.workspace, '.west', 'config'))) {
        return resolve(data.workspace);
      }
    }
  } catch {
    /* fall through to the top itself */
  }
  return resolve(top);
}

function defaultRoot(owner) {
  return join(dirname(owner), basename(owner) + '-wt');
}

function normalizePath(value) {
  return resolve(String(value ?? '')).replace(/[\\/]+$/, '').toLowerCase();
}

/** Registry entry whose worktree path is `top`, or null when `top` is not a worktree we created. */
function worktreeEntryFor(owner, top) {
  try {
    const registry = JSON.parse(readFileSync(join(owner, '.west', 'worktrees.json'), 'utf8'));
    for (const [slug, entry] of Object.entries(registry?.worktrees ?? {})) {
      if (entry && typeof entry.path === 'string' && normalizePath(entry.path) === normalizePath(top)) {
        return { slug, entry };
      }
    }
  } catch {
    // no registry yet, or unreadable: not a worktree
  }
  return null;
}

export function apply(ctx, rawConfig) {
  const config = {
    python: 'python',
    ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}),
  };

  function runCli(args, { json = false, signal } = {}) {
    return new Promise((resolvePromise, reject) => {
      const argv = [CLI, ...args];
      if (json) argv.push('--json');
      execFile(
        config.python,
        argv,
        {
          windowsHide: true,
          timeout: CLI_TIMEOUT_MS,
          maxBuffer: 32 * 1024 * 1024,
          signal,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        },
        (error, stdout, stderr) => {
          const out = String(stdout ?? '').trim();
          const err = String(stderr ?? '').trim();
          if (json) {
            try {
              const parsed = JSON.parse(out);
              resolvePromise({ parsed, error });
              return;
            } catch {
              // fall through to error reporting below
            }
          }
          if (error) {
            const message = (json ? '' : out) || err || String(error.message ?? error);
            reject(new Error(message.slice(0, 4000)));
            return;
          }
          resolvePromise({ out, err, error: null });
        },
      );
    });
  }

  function cleanError(error) {
    const text = String(error?.message ?? error ?? 'unknown error');
    return text.replace(/^error:\s*/i, '').trim();
  }

  // ---- agent tool -------------------------------------------------------
  const tool = {
    name: 'west_worktree',
    description:
      'Create, list, or remove multi-repository git worktrees of the west workspace that contains the current '
      + 'Session directory. A created worktree is a complete west workspace directory (one git worktree per '
      + 'project, branch wt/<slug>) sharing the source repositories\' object stores, placed at '
      + '`<source>-wt/<slug>` next to the source workspace; it can be opened as its own DSH workspace/session. '
      + 'Creation also mirrors the source workspace\'s non-project root entries (dotfiles, agent entries, links '
      + 're-rooted into the new worktree) and runs `<source>/.west/hooks/post-create.*` there, with hook failures '
      + 'reported as warnings. '
      + 'Requires the Session directory to be inside a west workspace (a directory holding .west/config, or '
      + 'below one). Use action "create" with a task slug, "list" to see existing worktrees, and "remove" to '
      + 'delete one (refuses uncommitted changes unless force=true).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'remove'], description: 'Operation to perform.' },
        slug: {
          type: 'string',
          description: 'Task name for create/remove: 1-64 characters of letters, digits, ".", "_" or "-". Required for create and remove.',
        },
        base: {
          type: 'string',
          enum: ['current', 'manifest'],
          description: 'For create: "current" (default) branches from each repository\'s current HEAD; "manifest" uses the revision pinned in west.yml where resolvable.',
        },
        force: {
          type: 'boolean',
          description: 'For remove: discard uncommitted changes and unmerged branches. Defaults to false.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const action = args && typeof args === 'object' ? args.action : undefined;
      if (action !== 'create' && action !== 'list' && action !== 'remove') {
        throw new Error('action must be "create", "list" or "remove"');
      }
      let cwd = process.cwd();
      try {
        if (exec?.agent) cwd = ctx.workingDirectory.get(exec.agent.session) || cwd;
      } catch {
        // keep the process directory
      }
      const cli = [];
      if (action === 'create') {
        if (typeof args.slug !== 'string' || args.slug.trim() === '') throw new Error('slug is required for create');
        cli.push('create', args.slug.trim());
        if (args.base === 'manifest') cli.push('--base', 'manifest');
        else if (args.base === undefined || args.base === 'current') cli.push('--base', 'current');
        else throw new Error('base must be "current" or "manifest"');
      } else if (action === 'list') {
        cli.push('list');
      } else {
        if (typeof args.slug !== 'string' || args.slug.trim() === '') throw new Error('slug is required for remove');
        cli.push('remove', args.slug.trim());
        if (args.force === true) cli.push('--force');
      }
      cli.push('--workspace', cwd);
      try {
        const { out, err } = await runCli(cli, { signal: exec?.signal });
        const text = [out, err].filter(Boolean).join('\n');
        return text || 'ok';
      } catch (error) {
        throw new Error(cleanError(error));
      }
    },
  };
  ctx.effect(() => ctx.tools.register(tool), 'west-worktree: tool');

  // ---- HTTP API for the client half ------------------------------------
  function loopbackAuthority(authority) {
    if (typeof authority !== 'string' || authority === '') return null;
    let url;
    try {
      url = new URL(`http://${authority}`);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && host !== '::1') return null;
    return `${host}:${url.port}`;
  }

  function isTrusted(request) {
    const hostKey = loopbackAuthority(request?.headers?.host);
    if (hostKey === null) return false;
    const origin = request?.headers?.origin;
    if (origin === undefined || origin === '') return true;
    try {
      const url = new URL(origin);
      if (url.protocol === 'dsh-app:') return true;
      return loopbackAuthority(url.host) === hostKey;
    } catch {
      return false;
    }
  }

  function sendJson(response, status, value) {
    response.writeHead(status, {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
    });
    response.end(JSON.stringify(value));
  }

  function readBody(request, limit = BODY_LIMIT) {
    return new Promise((resolvePromise, reject) => {
      let size = 0;
      const chunks = [];
      request.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          reject(new Error('request body too large'));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
      request.on('error', reject);
    });
  }

  /** Every registered DSH workspace whose main directory lies inside a west workspace. */
  function westWorkspacePaths() {
    const paths = [];
    const worktrees = [];
    try {
      for (const workspace of ctx.workspaceRegistry.list()) {
        try {
          const dir = ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId);
          if (!dir) continue;
          const top = findWestTop(dir);
          if (!top) continue;
          paths.push(dir);
          if (worktreeEntryFor(registryOwner(top), top)) worktrees.push(dir);
        } catch {
          // an environment that cannot be resolved is simply not offered
        }
      }
    } catch {
      // registry unavailable: offer nothing
    }
    return { paths, worktrees };
  }

  /** Detection result for one directory: is it inside a west workspace, and where would worktrees go? */
  function infoFor(dir) {
    const top = findWestTop(dir);
    if (!top) return { ok: true, isWest: false };
    const owner = registryOwner(top);
    const hit = worktreeEntryFor(owner, top);
    return {
      ok: true,
      isWest: true,
      requested: resolve(String(dir)),
      workspace: owner,
      root: defaultRoot(owner),
      isWorktree: hit !== null,
      worktree: hit === null ? null : {
        slug: hit.slug,
        path: resolve(top),
        branch: hit.entry.branch || null,
        createdAt: hit.entry.createdAt || null,
        repos: Array.isArray(hit.entry.repos) ? hit.entry.repos.length : 0,
      },
    };
  }

  async function api(request, response) {
    if (!isTrusted(request)) return sendJson(response, 403, { ok: false, error: 'forbidden origin' });
    const method = String(request?.method ?? 'GET').toUpperCase();
    try {
      if (method === 'GET') {
        let url;
        try {
          url = new URL(request.url || '/', 'http://localhost');
        } catch {
          return sendJson(response, 400, { ok: false, error: 'bad url' });
        }
        const target = url.searchParams.get('path');
        const found = westWorkspacePaths();
        if (target) {
          return sendJson(response, 200, { ...infoFor(target), westPaths: found.paths, worktreePaths: found.worktrees });
        }
        return sendJson(response, 200, { ok: true, westPaths: found.paths, worktreePaths: found.worktrees });
      }
      if (method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' });
      let payload;
      try {
        payload = JSON.parse(await readBody(request) || '{}');
      } catch {
        return sendJson(response, 400, { ok: false, error: 'invalid JSON body' });
      }
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        return sendJson(response, 400, { ok: false, error: 'body must be a JSON object' });
      }
      const action = payload.action;
      if (action !== 'create' && action !== 'remove' && action !== 'list') {
        return sendJson(response, 400, { ok: false, error: 'action must be create, list or remove' });
      }
      const dir = typeof payload.workspace === 'string' ? payload.workspace.trim() : '';
      if (!dir) return sendJson(response, 400, { ok: false, error: 'workspace is required' });
      if (action === 'create' && !findWestTop(dir)) {
        return sendJson(response, 400, { ok: false, error: 'this workspace is not a west workspace (no .west/config found)' });
      }
      const cli = [];
      if (action === 'create') {
        if (typeof payload.slug !== 'string' || payload.slug.trim() === '') {
          return sendJson(response, 400, { ok: false, error: 'slug is required' });
        }
        cli.push('create', payload.slug.trim());
        cli.push('--base', payload.base === 'manifest' ? 'manifest' : 'current');
      } else if (action === 'remove') {
        if (typeof payload.slug !== 'string' || payload.slug.trim() === '') {
          return sendJson(response, 400, { ok: false, error: 'slug is required' });
        }
        cli.push('remove', payload.slug.trim());
        if (payload.force === true) cli.push('--force');
      } else {
        cli.push('list');
      }
      cli.push('--workspace', dir);
      const { parsed } = await runCli(cli, { json: true });
      const status = parsed.ok ? 200 : 400;
      return sendJson(response, status, parsed);
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: cleanError(error) });
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: API_PATH, handler: api }),
    'west-worktree: api',
  );
}
