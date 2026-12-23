import path from 'node:path';
import {readdir} from 'node:fs/promises';

async function directories(directory) {
  try {
    return (await readdir(directory, {withFileTypes: true})).filter(entry => entry.isDirectory())
      .map(entry => entry.name);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export const GOAL_SESSION_ID_PATTERN = '^(?:session-)?(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$';
const sessionIdPattern = new RegExp(GOAL_SESSION_ID_PATTERN);

export async function findGoalSessionLog(home, sessionId) {
  if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId)) return null;
  const name = sessionId.startsWith('session-') ? sessionId : 'session-' + sessionId;
  const sessions = path.join(home, 'sessions');
  for (const workspace of await directories(sessions)) {
    const folder = path.join(sessions, workspace);
    if ((await directories(folder)).includes(name)) return path.join(folder, name, 'session.v4.jsonl');
  }
  return null;
}
