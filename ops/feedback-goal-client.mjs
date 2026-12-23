import http from 'node:http';

export function openFeedbackGoalClient(socketPath) {
  const request = (id, action, body, signal) => new Promise((resolve, reject) => {
    if (!/^[a-f0-9]{32}$/.test(id)) return reject(Error('反馈编号无效'));
    const timeout = AbortSignal.timeout(55000);
    const req = http.request({socketPath, path: '/internal/feedback-goals/' + id + '/' + action,
      method: body ? 'POST' : 'GET', headers: body ? {'Content-Type': 'application/json'} : {},
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout}, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 1048576) res.destroy(Error('修复任务的响应过大'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        let data;
        try { data = JSON.parse(Buffer.concat(chunks)); } catch { return reject(Error('修复服务返回了无效的响应')); }
        if (res.statusCode >= 400) {
          reject(Object.assign(Error(data.error || '修复服务请求失败'), {status: res.statusCode}));
        } else resolve(data);
      });
    });
    req.once('error', () => reject(Object.assign(Error('暂时无法连接修复服务'), {status: 503})));
    req.end(body ? JSON.stringify(body) : undefined);
  });
  return {
    start: (id, body, signal) => request(id, 'start', body, signal),
    status: (id, signal) => request(id, 'status', undefined, signal),
    resume: (id, body, signal) => request(id, 'continue', body, signal),
    finish: (id, body, signal) => request(id, 'finish', body, signal),
  };
}
