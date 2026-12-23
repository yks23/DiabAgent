import path from 'node:path';
import {randomBytes, scryptSync, timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {atomicWrite} from './goal-platform.mjs';

const USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,31}$/;
const RESERVED = new Set(['admin', 'root', 'system', 'administrator']);
const ROLES = new Set(['user', 'admin']);
const fail = (status, message) => { throw Object.assign(Error(message), {status}); };

function hashPassword(password, salt) {
  return scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, salt, expectedHex) {
  if (typeof password !== 'string' || !salt || !expectedHex) return false;
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function validateUsername(input) {
  const value = typeof input === 'string' ? input.trim() : '';
  if (!USERNAME_RE.test(value)) {
    fail(400, '用户名须为 2–32 位字母、数字、点、下划线或连字符，且以字母或数字开头');
  }
  if (RESERVED.has(value.toLowerCase())) fail(400, '该用户名为系统保留名，请更换');
  return value;
}

function validateDisplayName(input, fallback) {
  if (input === undefined || input === null) return fallback;
  if (typeof input !== 'string' || /[\u0000-\u001f]/.test(input)) fail(400, '显示名称格式无效');
  const trimmed = input.trim();
  if (trimmed.length > 40) fail(400, '显示名称最多 40 个字符');
  return trimmed || fallback;
}

function validatePassword(input) {
  if (typeof input !== 'string' || input.length < 6 || input.length > 128 || /[\u0000-\u001f]/.test(input)) {
    fail(400, '密码长度须为 6–128 位，且不能包含控制字符');
  }
  return input;
}

function validateRole(input) {
  if (input === undefined) return 'user';
  if (typeof input !== 'string' || !ROLES.has(input)) fail(400, '角色仅支持 user 或 admin');
  return input;
}

function toPublic(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName || row.username,
    role: row.role === 'admin' ? 'admin' : 'user',
    enabled: row.enabled !== false,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createConsoleUsers(root) {
  const file = path.join(root, 'console-users.json');
  let queue = Promise.resolve();
  const exclusive = fn => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };
  let cache = null;

  async function load() {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      const rows = Array.isArray(parsed?.users) ? parsed.users : Array.isArray(parsed) ? parsed : [];
      cache = rows.filter(r => r && typeof r.id === 'string' && typeof r.username === 'string');
    } catch (error) {
      if (error.code === 'ENOENT') cache = [];
      else throw error;
    }
    return cache;
  }

  async function persist(rows) {
    cache = rows;
    await atomicWrite(file, JSON.stringify({version: 1, users: rows}, null, 2) + '\n');
  }

  return {
    async list() {
      return (await load()).map(toPublic);
    },
    async get(id) {
      if (typeof id !== 'string' || !id) return null;
      const row = (await load()).find(item => item.id === id);
      return row ? toPublic(row) : null;
    },
    async authenticate(username, password) {
      const uname = typeof username === 'string' ? username.trim().toLowerCase() : '';
      if (!uname || typeof password !== 'string' || !password) return null;
      const rows = await load();
      const row = rows.find(item => item.username.toLowerCase() === uname);
      if (!row || row.enabled === false) return null;
      if (!verifyPassword(password, row.passwordSalt, row.passwordHash)) return null;
      return toPublic(row);
    },
    create(body) {
      return exclusive(async () => {
        const rows = [...await load()];
        if (rows.length >= 200) fail(409, '已达到 200 个用户上限');
        const username = validateUsername(body?.username);
        if (rows.some(item => item.username.toLowerCase() === username.toLowerCase())) {
          fail(409, '该用户名已存在');
        }
        const password = validatePassword(body?.password);
        const displayName = validateDisplayName(body?.displayName, username);
        const role = validateRole(body?.role);
        const now = new Date().toISOString();
        const salt = randomBytes(16).toString('hex');
        const row = {
          id: 'u_' + randomBytes(8).toString('hex'),
          username,
          displayName,
          role,
          enabled: true,
          passwordSalt: salt,
          passwordHash: hashPassword(password, salt),
          createdAt: now,
          updatedAt: now,
        };
        rows.push(row);
        await persist(rows);
        return toPublic(row);
      });
    },
    update(id, body) {
      return exclusive(async () => {
        const rows = [...await load()];
        const index = rows.findIndex(item => item.id === id);
        if (index < 0) fail(404, '用户不存在');
        const current = rows[index];
        const next = {...current};
        let passwordChanged = false;
        let disabledNow = false;
        if (body?.displayName !== undefined) {
          next.displayName = validateDisplayName(body.displayName, current.username);
        }
        if (body?.role !== undefined) {
          next.role = validateRole(body.role);
        }
        if (body?.enabled !== undefined) {
          if (typeof body.enabled !== 'boolean') fail(400, '启用状态必须为布尔值');
          if (current.enabled !== false && body.enabled === false) disabledNow = true;
          next.enabled = body.enabled;
        }
        if (body?.password !== undefined && body.password !== '') {
          const password = validatePassword(body.password);
          const salt = randomBytes(16).toString('hex');
          next.passwordSalt = salt;
          next.passwordHash = hashPassword(password, salt);
          passwordChanged = true;
        }
        next.updatedAt = new Date().toISOString();
        rows[index] = next;
        await persist(rows);
        return {user: toPublic(next), revokeSessions: passwordChanged || disabledNow};
      });
    },
    remove(id) {
      return exclusive(async () => {
        const rows = [...await load()];
        const index = rows.findIndex(item => item.id === id);
        if (index < 0) fail(404, '用户不存在');
        rows.splice(index, 1);
        await persist(rows);
        return {id, deleted: true};
      });
    },
  };
}
