import { handleCorsProxy } from './_lib/cors-proxy.js';

export async function onRequest(context) {
    const { request, next } = context;

    // 从 Cloudflare 特有的 Header 中获取客户端真实 IP
    const clientIp = request.headers.get("CF-Connecting-IP");

    // 待拉黑的 IP 列表
    const blacklistedIps = [

    ];

    if (blacklistedIps.includes(clientIp)) {
        // 立即返回 403 拒绝访问，不再执行后续逻辑
        return new Response("IP Banned", {
            status: 403,
            statusText: "Forbidden",
            headers: {
                "Content-Type": "text/plain; charset=utf-8"
            }
        });
    }

    // Pages 的函数路由匹配不了含 `//` 的路径（/cors/https://host/p 会退回静态资源），
    // 因此 /cors 请求在这里提前接管，再交给白名单代理实现。
    const { pathname } = new URL(request.url);
    if (pathname === '/cors' || pathname.startsWith('/cors/')) {
        const rest = pathname.slice('/cors'.length).replace(/^\/+/, '');
        return handleCorsProxy(request, { path: rest ? [rest] : [] }, 'middleware');
    }

    // 如果 IP 不在黑名单中，则继续处理请求
    return await next();
}
