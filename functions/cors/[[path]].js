/**
 * /cors/<url> 的直连路由。
 *
 * 实现见 `functions/_lib/cors-proxy.js`；大部分请求其实由 `functions/_middleware.js`
 * 提前接管（因为 Pages 路由匹配不了含 `//` 的路径），这里保留是为了不依赖中间件也能工作。
 */
import { onRequest as handleCors } from '../_lib/cors-proxy.js';

export const onRequest = handleCors;
