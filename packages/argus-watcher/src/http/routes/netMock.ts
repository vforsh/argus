import type { NetMockAddRequest, NetMockRemoveRequest } from '@vforsh/argus-core'
import type { WatcherRouteDefinition } from './defineRoute.js'
import { netMockAddRequestSchema, netMockRemoveRequestSchema } from '@vforsh/argus-core'
import { NET_MOCK_MAX_BODY_BYTES } from '@vforsh/argus-core'
import { defineJsonRoute } from './defineRoute.js'
import { respondApiError } from '../httpUtils.js'
import { NetMockBodyError } from '../../net/NetMockBodies.js'

/** An inline body travels base64-encoded inside JSON: ~4/3 of the decoded cap, plus room for the rest of the rule. */
const NET_MOCK_ADD_MAX_JSON_BYTES = Math.ceil((NET_MOCK_MAX_BODY_BYTES * 4) / 3) + 1_000_000

export const netMockRoutes: WatcherRouteDefinition[] = [
	defineJsonRoute({
		method: 'GET',
		path: '/net/mock',
		endpoint: 'net/mock',
		handle: ({ ctx }) => ctx.netMockController.getStatus({ attached: ctx.getCdpStatus().attached }),
	}),
	defineJsonRoute<NetMockAddRequest>({
		method: 'POST',
		path: '/net/mock/add',
		bodySchema: netMockAddRequestSchema,
		maxBodyBytes: NET_MOCK_ADD_MAX_JSON_BYTES,
		endpoint: 'net/mock/add',
		handle: ({ ctx, body }) => ctx.netMockController.addRule(body, ctx.getCdpStatus().attached),
		handleError: (res, error) => {
			if (!(error instanceof NetMockBodyError)) return false
			respondApiError(res, 400, error.code, error.message)
			return true
		},
	}),
	defineJsonRoute<NetMockRemoveRequest>({
		method: 'POST',
		path: '/net/mock/remove',
		bodySchema: netMockRemoveRequestSchema,
		endpoint: 'net/mock/remove',
		handle: ({ ctx, body }) => ctx.netMockController.removeRule(body.id),
	}),
	defineJsonRoute({
		method: 'POST',
		path: '/net/mock/clear',
		endpoint: 'net/mock/clear',
		handle: ({ ctx }) => ctx.netMockController.clearRules(),
	}),
]
