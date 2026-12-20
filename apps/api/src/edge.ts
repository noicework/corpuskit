import { MOVED_DOC_PAGE_IDS } from '../../../packages/core/src/docs.ts'
import { getPlatformDomain } from '../../../packages/core/src/platform-domain.ts'
import { portalHostnameForSlug } from './cloudflare-domains.ts'
import { OFF_PLATFORM_TRANSPORT_SECURITY, transportSecurityFor } from './portal-aliases.ts'

// The same set the API's own middleware sends; here it reaches the app shell,
// static assets and every response the Worker composes itself.
const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': "frame-ancestors 'none'",
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
}

/**
 * Give every safely provisioned portal hostname a stable root redirect while
 * the SPA retains its existing tenant-prefixed routes. A hostname can only
 * reach the Worker after Cloudflare has attached its exact Custom Domain.
 */
export function platformHostnameLocation(
  request: Pick<Request, 'method' | 'url'>,
  domain: string,
): string | null {
  const platformDomain = getPlatformDomain(domain)
  if (request.method !== 'GET' && request.method !== 'HEAD') return null
  const url = new URL(request.url)
  const hostname = url.hostname.toLowerCase()

  if (hostname === `www.${platformDomain}`) {
    return `https://${platformDomain}${url.pathname}${url.search}`
  }

  const suffix = `.${platformDomain}`
  if (!hostname.endsWith(suffix)) return null
  const slug = hostname.slice(0, -suffix.length)
  if (portalHostnameForSlug(slug, platformDomain) !== hostname || url.pathname !== '/') return null
  return `/t/${slug}${url.search}`
}

/**
 * The new address of a documentation page that moved, for a permanent redirect on the platform
 * apex. Null for every other request.
 */
export function movedDocsLocation(
  request: Pick<Request, 'method' | 'url'>,
  domain: string,
): string | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null
  const url = new URL(request.url)
  if (url.hostname.toLowerCase() !== getPlatformDomain(domain)) return null
  const id = /^\/docs\/([a-z0-9-]+)(?:\.html)?\/?$/.exec(url.pathname)?.[1]
  const moved = id && Object.hasOwn(MOVED_DOC_PAGE_IDS, id) ? MOVED_DOC_PAGE_IDS[id] : undefined
  return moved ? `/docs/${moved}${url.search}` : null
}

/** Static HTML is never stored; other assets and plain refusals cache for five minutes. */
export function secureAssetResponse(response: Response, status = response.status): Response {
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value)
  const type = headers.get('content-type') ?? ''
  headers.set('cache-control', type.includes('text/html') ? 'no-store' : 'public, max-age=300')
  return new Response(response.body, {
    status,
    statusText: status === response.status ? response.statusText : '',
    headers,
  })
}

/**
 * Every response leaves with the baseline headers. API responses already
 * carry the ones the Hono middleware sets; redirects, auth answers and the
 * ingress's own JSON gain them here without disturbing a streamed body.
 */
export function withSecurityHeaders(response: Response): Response {
  const missing = Object.entries(SECURITY_HEADERS).filter(([name]) => !response.headers.has(name))
  if (missing.length === 0) return response
  const headers = new Headers(response.headers)
  for (const [name, value] of missing) headers.set(name, value)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * `includeSubDomains` only inside the platform domain. Every other host (an alias, a reserved or
 * unknown host, or one whose lookup failed) may be a customer's apex domain, so its answers never
 * force HTTPS on every subdomain of it.
 */
export function hostTransportSecurity(
  request: Request,
  domain: string | undefined,
  response: Response,
): Response {
  let value = OFF_PLATFORM_TRANSPORT_SECURITY
  try {
    value = transportSecurityFor(
      new URL(request.url).hostname,
      getPlatformDomain(domain),
    )
  } catch {
    // Without a valid platform domain no host is inside it.
  }
  if (response.headers.get('strict-transport-security') === value) return response
  const headers = new Headers(response.headers)
  headers.set('strict-transport-security', value)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export function isPublicDocsPath(pathname: string): boolean {
  return pathname === '/docs' || pathname.startsWith('/docs/')
}

/** Marketing About and documentation pages stay on the apex, including raw asset URLs. */
export function apexOnlyDocument(url: URL, platformDomain: string): boolean {
  return (['/about', '/about/', '/about.html'].includes(url.pathname) ||
    isPublicDocsPath(url.pathname)) &&
    url.hostname !== platformDomain
}
