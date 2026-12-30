import { parseSkillDoc } from './frontmatter.js'
import { normalizeCatalogIcon } from './icon.js'
import { CATALOG_TIMEOUT_MS, MAX_JSON_BYTES, MAX_ZIP_BYTES, SKILLHUB_BASE } from '../shared/types.js'
import type { CatalogItem } from '../shared/types.js'

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const USER_AGENT = 'dsh-skill-manager/0.2.0'
const DOWNLOAD_TIMEOUT_MS = 60_000

export interface CatalogDetail {
  item: CatalogItem
  body: string
  version: string
  files: number
}

let queue: Promise<unknown> = Promise.resolve()

function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task)
  queue = next.catch(() => undefined)
  return next
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER_RE.test(value)
}

function fail(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function safeText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

async function readBody(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined)
    throw fail('archive_too_large', 'SkillHub 返回的内容超出大小限制')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw fail('archive_too_large', 'SkillHub 返回的内容超出大小限制')
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, size)
}

async function request(
  path: string,
  accept: string,
  limit: number,
  options: { follow?: boolean; timeoutMs?: number } = {},
): Promise<Buffer> {
  let response: Response
  try {
    response = await fetch(`${SKILLHUB_BASE}${path}`, {
      headers: { accept, 'user-agent': USER_AGENT },
      redirect: options.follow === true ? 'follow' : 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? CATALOG_TIMEOUT_MS),
    })
  } catch {
    throw fail('catalog_unreachable', 'SkillHub 暂时无法连接')
  }
  if (!response.ok) throw fail('catalog_unreachable', `SkillHub 返回 ${response.status}`)
  return readBody(response, limit)
}

async function requestJson(path: string): Promise<Record<string, unknown>> {
  const bytes = await request(path, 'application/json', MAX_JSON_BYTES)
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed as Record<string, unknown>
  } catch {
    throw fail('catalog_invalid', 'SkillHub 返回了无效 JSON')
  }
}

export function catalogItemOf(record: Record<string, unknown>): CatalogItem | null {
  const slug = typeof record['slug'] === 'string' ? record['slug'].trim() : ''
  if (!isIdentifier(slug)) return null
  const namespace = asObject(record['namespace'])
  const ownerRaw = typeof record['ownerName'] === 'string' && record['ownerName'].trim()
    ? record['ownerName'].trim()
    : safeText(namespace['handle'], 128)
  const owner = isIdentifier(ownerRaw) ? ownerRaw : 'skillhub'
  const title = safeText(record['name'], 200) || slug
  const summary = safeText(record['description_zh'], 500) || safeText(record['description'], 500)
  const downloads = count(record['downloads'])
  const version = safeText(record['version'], 64)
  const icon = normalizeCatalogIcon(record['iconUrl'])
  const topics: string[] = []
  if (Array.isArray(record['subCategories'])) {
    for (const value of record['subCategories']) {
      const name = safeText(asObject(value)['name'], 48)
      if (name && !topics.includes(name)) topics.push(name)
      if (topics.length >= 8) break
    }
  }
  return makeItem(owner, slug, title, summary, downloads, version, icon, topics.length > 0 ? topics : undefined)
}

function makeItem(
  owner: string,
  slug: string,
  title: string,
  summary: string,
  downloads: number | undefined,
  version: string | undefined,
  icon: string | undefined,
  topics: string[] | undefined,
): CatalogItem | null {
  if (!isIdentifier(owner) || !isIdentifier(slug)) return null
  const item: CatalogItem = {
    key: `${owner}/${slug}`,
    owner,
    slug,
    title,
    summary: summary.slice(0, 500),
  }
  if (downloads !== undefined) item.downloads = downloads
  if (version) item.version = version
  if (icon) item.icon = icon
  if (topics && topics.length > 0) item.topics = topics
  return item
}

function parseList(payload: Record<string, unknown>): { items: CatalogItem[]; total: number | undefined } {
  if (typeof payload['code'] === 'number' && payload['code'] !== 0) {
    throw fail('catalog_invalid', 'SkillHub 返回了错误响应')
  }
  const data = asObject(payload['data'])
  if (!Array.isArray(data['skills'])) throw fail('catalog_invalid', 'SkillHub 返回了无效的技能列表')
  const items: CatalogItem[] = []
  const seen = new Set<string>()
  for (const value of data['skills'] as unknown[]) {
    const item = catalogItemOf(asObject(value))
    if (item && !seen.has(item.key)) {
      seen.add(item.key)
      items.push(item)
    }
  }
  return { items, total: count(data['total']) }
}

export async function listPopular(options: { limit?: number; cursor?: string } = {}): Promise<{ items: CatalogItem[]; nextCursor: string | null }> {
  const pageSize = Math.min(Math.max(Math.trunc(options.limit ?? 10), 1), 100)
  const parsed = Number.parseInt(options.cursor ?? '1', 10)
  const page = Number.isFinite(parsed) && parsed >= 1 ? parsed : 1
  return serial(async () => {
    const params = new URLSearchParams({
      sortBy: 'downloads',
      order: 'desc',
      page: String(page),
      pageSize: String(pageSize),
    })
    const { items, total } = parseList(await requestJson(`/api/skills?${params.toString()}`))
    const hasMore = items.length > 0 && (total === undefined ? items.length === pageSize : page * pageSize < total)
    return { items, nextCursor: hasMore ? String(page + 1) : null }
  })
}

export async function search(options: { q: string; limit?: number }): Promise<CatalogItem[]> {
  const query = typeof options.q === 'string' ? options.q.trim() : ''
  if (query.length < 2 || query.length > 100) throw fail('invalid_name', '搜索词需为 2–100 个字符')
  const pageSize = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 100)
  return serial(async () => {
    const params = new URLSearchParams({ keyword: query, page: '1', pageSize: String(pageSize) })
    const { items } = parseList(await requestJson(`/api/skills?${params.toString()}`))
    return items.slice(0, pageSize)
  })
}

export async function fetchDetail(options: { owner: string; slug: string }): Promise<CatalogDetail> {
  const slug = typeof options.slug === 'string' ? options.slug.trim() : ''
  if (!isIdentifier(slug)) throw fail('invalid_name', '目录技能标识无效')
  return serial(async () => {
    const payload = await requestJson(`/api/v1/skills/${encodeURIComponent(slug)}`)
    const skill = asObject(payload['skill'])
    const latest = asObject(payload['latestVersion'])
    const ownerRecord = asObject(payload['owner'])
    const ownerHandle = safeText(ownerRecord['handle'], 128)
    const owner = isIdentifier(options.owner) ? options.owner : isIdentifier(ownerHandle) ? ownerHandle : 'skillhub'
    const title = safeText(skill['displayName'], 200) || slug
    const summaryZh = safeText(skill['summary_zh'], 4000)
    const summaryEn = safeText(skill['summary'], 4000)
    const summary = summaryZh || summaryEn
    const stats = asObject(skill['stats'])
    const tags = asObject(skill['tags'])
    const version = safeText(latest['version'], 64) || safeText(tags['latest'], 64) || '0.0.0'
    const icon = normalizeCatalogIcon(skill['iconUrl'])
    const item = makeItem(owner, slug, title, summary, count(stats['downloads']), version, icon, undefined)
    if (!item) throw fail('catalog_invalid', 'SkillHub 返回了无效的技能详情')

    let body = ''
    try {
      const params = new URLSearchParams({ path: 'SKILL.md' })
      if (version) params.set('version', version)
      const bytes = await request(
        `/api/v1/skills/${encodeURIComponent(slug)}/file?${params.toString()}`,
        'text/markdown, text/plain, */*',
        MAX_JSON_BYTES,
        { follow: true },
      )
      body = bytes.toString('utf8')
    } catch {
      body = ''
    }
    if (!body.trim()) body = summary
    return { item, body, version, files: 0 }
  })
}

export async function downloadArchive(options: { owner: string; slug: string; version?: string }): Promise<string> {
  const slug = typeof options.slug === 'string' ? options.slug.trim() : ''
  if (!isIdentifier(slug)) throw fail('invalid_name', '目录技能标识无效')
  return serial(async () => {
    const params = new URLSearchParams({ slug })
    if (typeof options.version === 'string' && options.version) params.set('version', options.version)
    const bytes = await request(
      `/api/v1/download?${params.toString()}`,
      'application/zip, application/octet-stream, */*',
      MAX_ZIP_BYTES,
      { follow: true, timeoutMs: DOWNLOAD_TIMEOUT_MS },
    )
    if (bytes.byteLength === 0) throw fail('catalog_invalid', '压缩包为空')
    return bytes.toString('base64')
  })
}
