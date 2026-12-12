/**
 * /cors/<url> —— 只转发白名单内的地址，用来绕开第三方站点的 CORS 限制。
 *
 * 用法（三种写法等价，推荐第一种）：
 *   /cors/https://3dtank.com/s/status.js        ← 未编码，直接写原地址
 *   /cors/https%3A%2F%2F3dtank.com%2Fs%2Fstatus.js%3Ft%3D123
 *   /cors?url=https%3A%2F%2F3dtank.com%2Fs%2Fstatus.js
 *   /cors/3dtank.com/s/status.js                ← 省略协议
 *
 * 只支持 GET / HEAD，且目标必须命中 ALLOWED_RULES（host + pathname 都匹配）。
 * 不跟随重定向、不携带 Cookie、不接受带用户名密码的 URL，避免被当成开放代理 / SSRF 跳板。
 *
 * 注意：Cloudflare Pages 的函数路由不匹配含 `//` 的路径（会退回静态资源 / index.html），
 * 所以 `functions/_middleware.js` 会先接管所有 /cors 请求，本文件只作为实现库 + 直连路由。
 */

const CACHE_TTL_SECONDS = 15;
const TIMEOUT_MS = 8000;

/* 白名单：host 可以是字符串或正则，path 可以是字符串或正则 */
const ALLOWED_RULES = [
  { host: '3dtank.com', path: '/s/status.js', note: '首页「全服实时在线」' },
  { host: 'testanki1.github.io', path: '/server_status.json', note: '测试服节点状态' },
  { host: /^balancer\.public-deploy\d+\.test-eu\.tankionline\.com$/, path: '/balancer', note: '测试服各节点负载' },
  { host: 'test.ru.tankionline.com', path: '/status', note: 'RU 测试服状态' }
];

function corsHeaders(extra = {}) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'access-control-allow-headers': 'content-type, accept',
    'access-control-max-age': '86400',
    ...extra
  };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    })
  });
}

/* 从 ?url= 或路径里取出目标地址；兼容 // 折叠、未编码、省略协议等写法 */
export function readTarget(request, params) {
  const url = new URL(request.url);
  const queryTarget = url.searchParams.get('url');
  if (queryTarget && queryTarget.trim()) {
    return { target: queryTarget.trim(), source: 'query' };
  }

  const segments = Array.isArray(params && params.path)
    ? params.path
    : params && params.path
      ? [params.path]
      : [];

  let raw = segments.length ? segments.join('/') : url.pathname.replace(/^\/cors\/?/, '');
  try {
    raw = decodeURIComponent(raw);
  } catch (error) {
    /* 保留原样，后面按非法地址处理 */
  }
  raw = raw.trim();

  if (/^https?:/i.test(raw)) {
    raw = raw.replace(/^https?:\/*/i, (matched) => (matched.toLowerCase().startsWith('https') ? 'https://' : 'http://'));
  } else if (/^[\w.-]+(:\d+)?(\/|$)/.test(raw)) {
    raw = 'https://' + raw;
  }

  return { target: raw, source: 'path' };
}

export function matchRule(target) {
  let url;
  try {
    url = new URL(target);
  } catch (error) {
    return null;
  }

  if (url.protocol !== 'https:') return null;
  if (url.port && url.port !== '443') return null;
  if (url.username || url.password) return null;

  const rule = ALLOWED_RULES.find((item) => {
    const hostOk = item.host instanceof RegExp ? item.host.test(url.hostname) : item.host === url.hostname;
    const pathOk = item.path instanceof RegExp ? item.path.test(url.pathname) : item.path === url.pathname;
    return hostOk && pathOk;
  });

  return rule ? { url, rule } : null;
}

export async function handleCorsProxy(request, params, via = 'route') {
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return jsonResponse(405, { error: '只支持 GET / HEAD', code: 'METHOD_NOT_ALLOWED' });
  }

  const { target, source } = readTarget(request, params);
  if (!target) {
    return jsonResponse(400, {
      error: '用法：/cors/<url>，例如 /cors/https://3dtank.com/s/status.js',
      code: 'MISSING_TARGET'
    });
  }

  const matched = matchRule(target);
  if (!matched) {
    return jsonResponse(403, {
      error: '该地址不在白名单内',
      code: 'NOT_ALLOWED',
      target
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const upstream = await fetch(matched.url.toString(), {
      method,
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        accept: request.headers.get('accept') || '*/*',
        'user-agent': 'findorp-cors-proxy'
      }
    });

    if (upstream.status >= 300 && upstream.status < 400) {
      return jsonResponse(502, { error: '上游发生重定向，已拒绝跟随', code: 'REDIRECT_BLOCKED', status: upstream.status });
    }

    return new Response(method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: corsHeaders({
        'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
        'cache-control': upstream.ok ? `public, max-age=${CACHE_TTL_SECONDS}` : 'no-store',
        'x-cors-proxy-host': matched.url.hostname,
        'x-cors-proxy-target-source': source,
        'x-cors-proxy-via': via
      })
    });
  } catch (error) {
    const aborted = error && error.name === 'AbortError';
    return jsonResponse(aborted ? 504 : 502, {
      error: aborted ? '上游请求超时' : '上游请求失败',
      code: aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
      detail: String((error && error.message) || error)
    });
  } finally {
    clearTimeout(timer);
  }
}

/* 直连路由（functions/cors/[[path]].js）用这个形状 */
export function onRequest(context) {
  return handleCorsProxy(context.request, context.params, 'route');
}
