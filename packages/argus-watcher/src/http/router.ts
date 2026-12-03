import type http from 'node:http'
import type { RouteContext } from './routes/types.js'
import { respondApiError } from './httpUtils.js'
import { watcherRoutes } from './routes/index.js'
import { NET_MOCK_BODY_PATH_PREFIX, writeServedNetMockBody } from '../net/NetMockBodies.js'

const routes = new Map<string, (typeof watcherRoutes)[number]>(watcherRoutes.map((route) => [`${route.method} ${route.path}`, route]))

/** Dispatch an incoming request to the matching route handler, or respond 404. */
export const dispatch = (req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: RouteContext): void => {
	// Large net-mock bodies: Chrome fetches these itself (any method, CORS preflight included).
	if (url.pathname.startsWith(NET_MOCK_BODY_PATH_PREFIX)) {
		writeServedNetMockBody(req, res, ctx.netMockController.getServedBody(url.pathname.slice(NET_MOCK_BODY_PATH_PREFIX.length)))
		return
	}
	const entry = routes.get(`${req.method} ${url.pathname}`)
	if (!entry || (entry.extensionOnly && !ctx.sourceHandle)) {
		respondApiError(res, 404, 'not_found', 'Not found')
		return
	}
	void entry.handler(req, res, url, ctx)
}
