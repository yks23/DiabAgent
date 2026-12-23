"""Forward only the Agent console path, preserving existing AAPS routes."""
import httpx
from starlette.responses import RedirectResponse, Response, StreamingResponse

HOP = {b'connection', b'keep-alive', b'proxy-authenticate', b'proxy-authorization',
       b'te', b'trailer', b'transfer-encoding', b'upgrade'}


def filtered(headers):
    blocked = set(HOP)
    for key, value in headers:
        if key.lower() == b'connection':
            blocked.update(part.strip().lower() for part in value.split(b','))
    return [(k, v) for k, v in headers if k.lower() not in blocked]


class ConsoleMount:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        path = scope['path']
        if path == '/speech':
            return await RedirectResponse('/speech/', status_code=307)(scope, receive, send)
        speech = path.startswith('/speech/')
        if path == '/agent-console':
            return await RedirectResponse('/agent-console/', status_code=307)(scope, receive, send)
        if not speech and not path.startswith('/agent-console/'):
            return await self.app(scope, receive, send)
        headers = filtered(scope['headers'])
        host = dict(headers).get(b'host')
        if host != b'diabagent.example.com':
            return await Response(status_code=403)(scope, receive, send)
        # The domain is published through the existing TLS reverse proxy.
        headers = [(k, v) for k, v in headers if k.lower() != b'x-forwarded-proto']
        headers.append((b'x-forwarded-proto', b'https'))
        body = bytearray()
        while True:
            message = await receive()
            if message['type'] == 'http.disconnect':
                return
            body.extend(message.get('body', b''))
            if len(body) > (32 * 1024 * 1024 if speech else 17 * 1024 * 1024 if path == "/agent-console/api/dsh/message" else 65536):
                return await Response(status_code=413)(scope, receive, send)
            if not message.get('more_body', False):
                break
        raw_path = scope.get('raw_path', path.encode()).decode('ascii')
        query = scope.get('query_string', b'')
        url = ('http://speech-ai-web:18450' + raw_path[len('/speech'):] if speech
               else 'http://diabagent-app:18449' + raw_path)
        if query:
            url += '?' + query.decode('ascii')
        async with httpx.AsyncClient(timeout=httpx.Timeout(20, read=None), trust_env=False) as client:
            request = client.build_request(scope['method'], url, headers=headers, content=bytes(body))
            try:
                upstream = await client.send(request, stream=True, follow_redirects=False)
            except httpx.HTTPError:
                return await Response('Agent console unavailable', status_code=502)(scope, receive, send)
            try:
                response = StreamingResponse(upstream.aiter_raw(), status_code=upstream.status_code)
                response.raw_headers = filtered(upstream.headers.raw)
                await response(scope, receive, send)
            finally:
                await upstream.aclose()
