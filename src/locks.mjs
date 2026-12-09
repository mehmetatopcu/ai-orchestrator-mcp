import { mkdir, open, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_STALE_MS = 3 * 60 * 60 * 1000;

function lockFilePath(stateRoot, project) {
  const safeName = project === '.' ? '_workspace' : project.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(stateRoot, `${safeName}.lock`);
}

async function clearIfStale(lockPath, staleMs) {
  const info = await stat(lockPath);
  if (Date.now() - info.mtimeMs > staleMs) {
    await unlink(lockPath);
    return true;
  }
  return false;
}

/**
 * Acquires an exclusive per-project lock file atomically and returns a release callback.
 * Automatically reclaims stale locks older than `staleMs`.
 */
export async function acquireProjectLock(stateRoot, project, staleMs = DEFAULT_STALE_MS) {
  await mkdir(stateRoot, { recursive: true });
  const lockPath = lockFilePath(stateRoot, project);

  try {
    const handle = await open(lockPath, 'wx');
    await handle.writeFile(JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
    return async () => {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
    };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      if (await clearIfStale(lockPath, staleMs)) {
        return acquireProjectLock(stateRoot, project, staleMs);
      }
    } catch (statError) {
      if (statError.code === 'ENOENT') {
        return acquireProjectLock(stateRoot, project, staleMs);
      }
    }
    throw new Error(
      `Another implementation task is already running for "${project}". Concurrent writers are blocked to prevent conflicting file edits.`,
    );
  }
}

/**
 * Verifies that no active implementation lock is held for `project`.
 */
export async function ensureProjectUnlocked(stateRoot, project, staleMs = DEFAULT_STALE_MS) {
  const lockPath = lockFilePath(stateRoot, project);
  try {
    const cleared = await clearIfStale(lockPath, staleMs);
    if (!cleared) {
      throw new Error(
        `An implementation task is currently in progress for "${project}"; read-only consultation or review cannot start until it finishes.`,
      );
    }
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
}
