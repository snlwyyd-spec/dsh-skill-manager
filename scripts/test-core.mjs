import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { strToU8, zipSync } from 'fflate'

import {
  buildSkillDocument,
  isSkillName,
  normalizeSkillName,
  parseSkillDoc,
} from '../dist/host/frontmatter.js'
import { createSkill, deleteSkill, detailOf, hashFiles, importPackage, isInsideDirectory, normalizeArchivePath, resetSkillIcon, setSkillIcon, stateOf, unpackPayload } from '../dist/host/ops.js'
import { iconFileAt, normalizeCatalogIcon } from '../dist/host/icon.js'
import { createProvider, invalidateKnownNames, PROVIDER_NAME } from '../dist/host/provider.js'
import { searchReferenceOf } from '../dist/host/clawhub.js'
import { assignSkillGroup, createGroup, deleteGroup, moveGroup, renameGroup } from '../dist/host/groups.js'
import { uninstallFromCatalog } from '../dist/host/installs.js'
import { registerRoutes } from '../dist/host/routes.js'
import { registerCreateTool } from '../dist/host/tool.js'
import { skillCenterDomain, SkillStore } from '../dist/host/store.js'
import { apply as applyPlugin, name as PLUGIN_NAME } from '../dist/index.js'
import {
  CREATE_TOOL_NAME,
  CREATOR_SKILL_NAME,
  PANEL_ID,
  ROUTE_PREFIX,
} from '../dist/shared/types.js'

let passed = 0
const failures = []

async function test(name, run) {
  try {
    await run()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

await test('normalizeSkillName builds kebab-case names', () => {
  assert.equal(normalizeSkillName('My Skill'), 'my-skill')
  assert.equal(normalizeSkillName('  --Foo__Bar-- '), 'foo-bar')
  assert.equal(normalizeSkillName('PPT 助手'), 'ppt')
  assert.equal(normalizeSkillName('!!!'), '')
  assert.equal(isSkillName('ppt-export'), true)
  assert.equal(isSkillName('PPT-Export'), false)
})

await test('parseSkillDoc reads frontmatter and body', () => {
  const doc = parseSkillDoc('---\nname: demo\ndescription: "A demo: skill"\nuser-invocable: false\n---\n\n# Body\n')
  assert.equal(doc.hasFrontmatter, true)
  assert.equal(doc.map.name, 'demo')
  assert.equal(doc.map.description, 'A demo: skill')
  assert.equal(doc.map['user-invocable'], 'false')
  assert.equal(doc.body, '# Body')
  assert.equal(parseSkillDoc('# no frontmatter').hasFrontmatter, false)
})

await test('parseSkillDoc folds YAML block scalars', () => {
  const folded = parseSkillDoc('---\nname: demo\ndescription: >\n  line one\n  line two\n---\nbody')
  assert.equal(folded.map.description, 'line one line two')
  const literal = parseSkillDoc('---\nname: demo\ndescription: |\n  line one\n  line two\n---\nbody')
  assert.equal(literal.map.description, 'line one\nline two')
})

await test('buildSkillDocument round-trips through parseSkillDoc', () => {
  const built = buildSkillDocument({ name: 'demo', description: 'Use when testing', body: 'Step 1' })
  const parsed = parseSkillDoc(built)
  assert.equal(parsed.map.name, 'demo')
  assert.equal(parsed.map.description, 'Use when testing')
  assert.equal(parsed.body, 'Step 1')
})

await test('normalizeArchivePath rejects escapes and accepts nested paths', () => {
  assert.equal(normalizeArchivePath('skill\\refs\\a.txt'), 'skill/refs/a.txt')
  assert.equal(normalizeArchivePath('./skill/SKILL.md'), 'skill/SKILL.md')
  assert.equal(normalizeArchivePath('docs/中文 说明.md'), 'docs/中文 说明.md')
  assert.equal(normalizeArchivePath('附件/数据-2026.csv'), '附件/数据-2026.csv')
  assert.equal(normalizeArchivePath('../evil.md'), null)
  assert.equal(normalizeArchivePath('目录/../越界.md'), null)
  assert.equal(normalizeArchivePath('/abs/SKILL.md'), null)
  assert.equal(normalizeArchivePath('C:/x/SKILL.md'), null)
  assert.equal(normalizeArchivePath('a/../../b.md'), null)
})

await test('unpackPayload strips a single wrapper directory', () => {
  const zip = zipSync({
    'my-skill/SKILL.md': strToU8('---\nname: my-skill\ndescription: demo\n---\nbody'),
    'my-skill/references/a.txt': strToU8('hello'),
  })
  const archive = unpackPayload({ kind: 'zip', zip: Buffer.from(zip).toString('base64') })
  assert.equal(archive.name, 'my-skill')
  assert.deepEqual([...archive.files.keys()].sort(), ['SKILL.md', 'references/a.txt'])
})

await test('unpackPayload rejects missing or duplicate SKILL.md', () => {
  const missing = zipSync({ 'a/readme.md': strToU8('x') })
  assert.throws(
    () => unpackPayload({ kind: 'zip', zip: Buffer.from(missing).toString('base64') }),
    error => error.code === 'archive_invalid',
  )
  const duplicate = zipSync({ 'a/SKILL.md': strToU8('x'), 'b/SKILL.md': strToU8('y') })
  assert.throws(
    () => unpackPayload({ kind: 'zip', zip: Buffer.from(duplicate).toString('base64') }),
    error => error.code === 'archive_invalid',
  )
})

await test('unpackPayload rejects unsafe zip paths', () => {
  const unsafe = zipSync({ '../SKILL.md': strToU8('x') })
  assert.throws(
    () => unpackPayload({ kind: 'zip', zip: Buffer.from(unsafe).toString('base64') }),
    error => error.code === 'path_unsafe',
  )
})

await test('unpackPayload accepts Unicode file names', () => {
  const zip = zipSync({
    '中文技能/SKILL.md': strToU8('---\nname: cn-skill\ndescription: 中文\n---\n正文'),
    '中文技能/说明/用法.md': strToU8('用法'),
  })
  const archive = unpackPayload({ kind: 'zip', zip: Buffer.from(zip).toString('base64') })
  assert.equal(archive.name, '中文技能')
  assert.deepEqual([...archive.files.keys()].sort(), ['SKILL.md', '说明/用法.md'])
})

await test('provider publishes 298 overrides and the bundled creator', async () => {
  const control = { signal: new AbortController().signal, invalidate: () => {} }
  const store = { ready: async () => {}, failClosed: false, disabledSet: () => new Set(['legacy-skill']) }
  const provider = createProvider(control, store)
  const candidates = await provider.list({})
  const disabled = candidates.find(item => item.name === 'legacy-skill')
  assert.ok(disabled)
  assert.equal(disabled.rank, 298)
  assert.equal(disabled.invocation.modelInvocable, false)
  assert.equal(disabled.invocation.userInvocable, false)
  const creator = candidates.find(item => item.name === 'skill-manager-creator')
  assert.ok(creator)
  assert.equal(creator.rank, 350)
  assert.equal(creator.invocation.modelInvocable, true)

  const remoteOnly = await provider.list({ host: 'remote-1', hostIsOnlyMachine: true })
  assert.deepEqual(remoteOnly, [])
  const localFallback = await provider.list({ hostIsOnlyMachine: true })
  assert.ok(localFallback.some(item => item.name === 'skill-manager-creator'))
})

await test('provider fails closed over every known name when storage is unreadable', async () => {
  const control = { signal: new AbortController().signal, invalidate: () => {} }
  const store = { ready: async () => {}, failClosed: true, disabledSet: () => new Set() }
  const provider = createProvider(control, store)
  const names = (await provider.list({})).map(item => item.name)
  assert.ok(names.includes('skill-manager-creator'))
})

await test('apply registers provider effects before storage can yield or dispose the context', async () => {
  let active = true
  let provider
  let registrations = 0
  let resolveOpen
  let closeCalls = 0
  const open = new Promise(resolve => {
    resolveOpen = resolve
  })
  const rows = new Map()
  const table = {
    get: key => rows.get(key),
    entries: () => rows.entries(),
    put: async (key, value) => {
      rows.set(key, value)
    },
    delete: async key => rows.delete(key),
  }
  const domain = {
    table: () => table,
    close: async () => {
      closeCalls += 1
    },
  }
  const noopDispose = () => {}
  const services = new Map([
    ['storageDomain', { open: () => open }],
    ['tools', { register: () => noopDispose }],
    ['webServer', { register: () => noopDispose }],
    ['agents', { list: () => [] }],
  ])
  const ctx = {
    skills: {
      registerProvider(create) {
        if (!active) {
          throw Object.assign(new Error('cannot create effect on inactive context'), { code: 'INACTIVE_EFFECT' })
        }
        provider = create({ signal: new AbortController().signal, invalidate: () => {} })
        registrations += 1
        return noopDispose
      },
      snapshot: async () => ({ skills: [], complete: true }),
    },
    get: name => services.get(name),
    on: () => noopDispose,
    emit: () => {},
    effect(fn) {
      if (!active) {
        throw Object.assign(new Error('cannot create effect on inactive context'), { code: 'INACTIVE_EFFECT' })
      }
      return fn()
    },
  }

  const dispose = applyPlugin(ctx)
  assert.equal(typeof dispose, 'function')
  assert.equal(registrations, 1)
  assert.ok(provider)

  active = false
  resolveOpen(domain)
  await Promise.resolve()
  await Promise.resolve()
  assert.ok((await provider.list({})).some(item => item.name === 'skill-manager-creator'))

  dispose()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(closeCalls, 1)
})

await test('store refuses writes when storage is missing', async () => {
  const store = new SkillStore({})
  await store.ready()
  assert.equal(store.writable, false)
  assert.equal(store.failClosed, true)
  await assert.rejects(store.setEnabled('demo', false), error => error.code === 'policy_unavailable')
})

await test('store persists a sorted disabled policy', async () => {
  const tables = { policy: new Map(), catalog_installs: new Map(), icon_overrides: new Map(), groups: new Map() }
  const table = name => ({
    get: key => tables[name].get(key),
    entries: () => tables[name].entries(),
    put: async (key, value) => {
      tables[name].set(key, value)
    },
    delete: async key => tables[name].delete(key),
  })
  const ctx = { get: name => (name === 'storageDomain' ? { open: async () => ({ table }) } : undefined) }
  const store = new SkillStore(ctx)
  await store.ready()
  assert.equal(store.writable, true)
  await store.setEnabled('b-skill', false)
  await store.setEnabled('a-skill', false)
  assert.deepEqual(store.policy().disabled, ['a-skill', 'b-skill'])
  await store.setEnabled('a-skill', true)
  assert.deepEqual(store.disabledSet(), new Set(['b-skill']))
})

await test('store retries transient already-open errors after a hot reload', async () => {
  const rows = new Map()
  const table = {
    get: key => rows.get(key),
    entries: () => rows.entries(),
    put: async (key, value) => { rows.set(key, value) },
    delete: async key => { rows.delete(key) },
  }
  let calls = 0
  const ctx = {
    get: name => (name === 'storageDomain'
      ? {
          open: async () => {
            calls += 1
            if (calls < 3) throw new Error("domain 'dsh_skill_manager' is already open")
            return { table: () => table, close: async () => {} }
          },
        }
      : undefined),
  }
  const store = new SkillStore(ctx)
  await store.ready()
  assert.equal(calls, 3)
  assert.equal(store.writable, true)
  assert.equal(store.failClosed, false)
  assert.equal(store.warning, null)
  assert.deepEqual(store.groupsState(), { groups: [], assignments: {} })
})

function memoryDeps(options = {}) {
  const tables = { policy: new Map(), catalog_installs: new Map(), icon_overrides: new Map(), groups: new Map() }
  const table = name => ({
    get: key => tables[name].get(key),
    entries: () => tables[name].entries(),
    put: async (key, value) => {
      tables[name].set(key, value)
    },
    delete: async key => tables[name].delete(key),
  })
  const ctx = { get: name => (name === 'storageDomain' ? { open: async () => ({ table }) } : undefined) }
  const store = new SkillStore(ctx)
  const deps = { ctx, store, latestCatalogVersion: options.latestCatalogVersion ?? (async () => undefined) }
  return { ctx, store, deps }
}

async function postJson(route, path, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')])
  req.method = 'POST'
  req.url = `/dsh-skill-manager${path}`
  req.headers = { 'content-type': 'application/json', host: '127.0.0.1:13129' }
  let status = 0
  let raw = ''
  const res = {
    writeHead(code) { status = code },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        raw += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      }
    },
  }
  await route.handler(req, res)
  return { status, json: JSON.parse(raw) }
}

await test('createSkill writes supporting files and rejects escaped paths', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsc-create-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { deps } = memoryDeps()
    await assert.rejects(
      createSkill(deps, {
        name: 'demo',
        description: 'demo skill',
        body: '# body',
        files: [{ path: '../escape.md', content: 'x' }],
      }),
      error => error.code === 'path_unsafe',
    )
    const result = await createSkill(deps, {
      name: 'demo',
      description: 'demo skill',
      body: '# body',
      files: [{ path: 'references/topic.md', content: 'detail' }],
    })
    assert.equal(readFileSync(join(dirname(result.path), 'references', 'topic.md'), 'utf8'), 'detail')
  } finally {
    process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

await test('iconFileAt reads bundle icons and refuses paths outside the skill', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsc-icon-'))
  const outside = join(home, 'outside.svg')
  writeFileSync(outside, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"></svg>')
  const bundle = join(home, 'bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(bundle, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"></svg>')
  try {
    const found = await iconFileAt(bundle)
    assert.equal(found?.mediaType, 'image/svg+xml')
    const empty = join(home, 'empty')
    mkdirSync(empty, { recursive: true })
    assert.equal(await iconFileAt(empty, '../outside.svg'), undefined)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('normalizeCatalogIcon accepts https and image data, rejects other schemes', () => {
  assert.equal(normalizeCatalogIcon('https://example.com/icon.png'), 'https://example.com/icon.png')
  assert.equal(normalizeCatalogIcon('/icon.png'), 'https://clawhub.ai/icon.png')
  assert.equal(normalizeCatalogIcon('http://example.com/icon.png'), undefined)
  assert.equal(normalizeCatalogIcon('javascript:alert(1)'), undefined)
  assert.match(
    normalizeCatalogIcon(`data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`) ?? '',
    /^data:image\/png;base64,/,
  )
})

await test('skill icon overrides resolve ahead of file icons and can be reset', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsc-override-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, store, deps } = memoryDeps()
    await createSkill(deps, { name: 'icon-demo', description: 'demo', body: '# body' })
    await store.putInstall({
      key: 'owner/icon-demo',
      name: 'icon-demo',
      version: '1.0.0',
      installedAt: Date.now(),
      files: [],
      icon: 'https://example.com/icon.png',
    })
    let state = await stateOf(deps)
    assert.deepEqual(state.skills.find(skill => skill.name === 'icon-demo')?.icon, {
      url: 'https://example.com/icon.png',
      source: 'market',
    })
    const glyph = await setSkillIcon(deps, { name: 'icon-demo', kind: 'glyph', value: 'search' })
    assert.deepEqual(glyph, { icon: { glyph: 'search', source: 'override' } })
    state = await stateOf(deps)
    assert.deepEqual(state.skills.find(skill => skill.name === 'icon-demo')?.icon, { glyph: 'search', source: 'override' })
    const image = await setSkillIcon(deps, {
      name: 'icon-demo',
      kind: 'image',
      value: `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`,
    })
    assert.equal(image.icon.source, 'override')
    assert.match(image.icon.url ?? '', /^\/dsh-skill-manager\/api\/skill-icon\?/)
    await assert.rejects(
      setSkillIcon(deps, { name: 'icon-demo', kind: 'glyph', value: 'nope' }),
      error => error.code === 'invalid_icon',
    )
    await resetSkillIcon(deps, 'icon-demo')
    state = await stateOf(deps)
    assert.deepEqual(state.skills.find(skill => skill.name === 'icon-demo')?.icon, {
      url: 'https://example.com/icon.png',
      source: 'market',
    })
  } finally {
    process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

await test('deleteSkill removes an agents-root copy when no dsh copy exists', async () => {
  const dshHome = mkdtempSync(join(tmpdir(), 'dsc-dsh-'))
  const agentsHome = mkdtempSync(join(tmpdir(), 'dsc-agents-'))
  const previousDsh = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = dshHome
  process.env.DSH_AGENTS_HOME = agentsHome
  try {
    const target = join(agentsHome, 'skills', 'shared-skill')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'SKILL.md'), '---\nname: shared-skill\ndescription: shared\n---\nbody')
    const { deps } = memoryDeps()
    const result = await deleteSkill(deps, 'shared-skill')
    assert.equal(result.removed, target)
  } finally {
    process.env.DSH_HOME = previousDsh
    process.env.DSH_AGENTS_HOME = previousAgents
    rmSync(dshHome, { recursive: true, force: true })
    rmSync(agentsHome, { recursive: true, force: true })
  }
})

await test('state and detail match provider fail-closed behavior when storage is unreadable', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsc-failclosed-'))
  const agents = mkdtempSync(join(tmpdir(), 'dsc-failclosed-agents-'))
  const previousDsh = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = home
  process.env.DSH_AGENTS_HOME = agents
  try {
    const dir = join(home, 'skills', 'fail-closed-demo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: fail-closed-demo\ndescription: demo\n---\nbody')
    const store = new SkillStore({})
    await store.ready()
    assert.equal(store.failClosed, true)
    const deps = { ctx: {}, store, latestCatalogVersion: async () => undefined }
    const state = await stateOf(deps)
    assert.equal(state.writable, false)
    assert.equal(state.skills.find(skill => skill.name === 'fail-closed-demo')?.enabled, false)
    const detail = await detailOf(deps, 'fail-closed-demo')
    assert.equal(detail.skill.enabled, false)
    // The provider agrees: the same skill is shadowed at rank 298 while storage is unreadable.
    invalidateKnownNames()
    const provider = createProvider({ signal: new AbortController().signal, invalidate: () => {} }, store)
    const candidates = await provider.list({})
    assert.ok(candidates.some(item => item.name === 'fail-closed-demo' && item.rank === 298))
  } finally {
    process.env.DSH_HOME = previousDsh
    process.env.DSH_AGENTS_HOME = previousAgents
    rmSync(home, { recursive: true, force: true })
    rmSync(agents, { recursive: true, force: true })
  }
})

await test('state computes market update and local-modification flags instead of hard-coding false', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsc-catalog-'))
  const agents = mkdtempSync(join(tmpdir(), 'dsc-catalog-agents-'))
  const previousDsh = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = home
  process.env.DSH_AGENTS_HOME = agents
  try {
    let latest = '1.0.0'
    const { deps, store } = memoryDeps({ latestCatalogVersion: async () => latest })
    await createSkill(deps, { name: 'catalog-demo', description: 'demo', body: '# body' })
    const dir = join(home, 'skills', 'catalog-demo')
    const docPath = join(dir, 'SKILL.md')
    await store.putInstall({
      key: 'owner/catalog-demo',
      name: 'catalog-demo',
      version: '1.0.0',
      installedAt: Date.now(),
      files: hashFiles(new Map([['SKILL.md', readFileSync(docPath)]])),
    })
    let state = await stateOf(deps)
    let view = state.skills.find(skill => skill.name === 'catalog-demo')
    assert.equal(view.catalog.updateAvailable, false)
    assert.equal(view.catalog.localModified, false)

    writeFileSync(docPath, readFileSync(docPath, 'utf8') + '\nextra\n')
    latest = '2.0.0'
    state = await stateOf(deps)
    view = state.skills.find(skill => skill.name === 'catalog-demo')
    assert.equal(view.catalog.localModified, true)
    assert.equal(view.catalog.updateAvailable, true)
    const detail = await detailOf(deps, 'catalog-demo')
    assert.equal(detail.skill.catalog.localModified, true)
    assert.equal(detail.skill.catalog.updateAvailable, true)
  } finally {
    process.env.DSH_HOME = previousDsh
    process.env.DSH_AGENTS_HOME = previousAgents
    rmSync(home, { recursive: true, force: true })
    rmSync(agents, { recursive: true, force: true })
  }
})

await test('isInsideDirectory rejects sibling-prefix and same paths', () => {
  const base = join(tmpdir(), 'dsc-root')
  const root = join(base, 'skills')
  assert.equal(isInsideDirectory(root, join(root, 'demo')), true)
  assert.equal(isInsideDirectory(root, join(base, 'skills-other', 'demo')), false)
  assert.equal(isInsideDirectory(root, root), false)
  assert.equal(isInsideDirectory(root, join(root, '..', 'other')), false)
})

await test('import overwrite refuses a symlinked skill target', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsc-symlink-'))
  const agents = mkdtempSync(join(tmpdir(), 'dsc-symlink-agents-'))
  const previousDsh = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = home
  process.env.DSH_AGENTS_HOME = agents
  try {
    const outside = join(home, 'outside-skill')
    mkdirSync(outside, { recursive: true })
    const outsideDoc = '---\nname: link-demo\ndescription: outside\n---\noutside'
    writeFileSync(join(outside, 'SKILL.md'), outsideDoc)
    const root = join(home, 'skills')
    mkdirSync(root, { recursive: true })
    const link = join(root, 'link-demo')
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    const { deps } = memoryDeps()
    const zip = zipSync({ 'SKILL.md': strToU8('---\nname: link-demo\ndescription: replacement\n---\nnew') })
    await assert.rejects(
      importPackage(deps, { kind: 'zip', zip: Buffer.from(zip).toString('base64'), conflict: 'overwrite' }),
      error => error.code === 'path_unsafe',
    )
    assert.equal(readFileSync(join(outside, 'SKILL.md'), 'utf8'), outsideDoc)
    assert.equal(lstatSync(link).isSymbolicLink(), true)
  } finally {
    process.env.DSH_HOME = previousDsh
    process.env.DSH_AGENTS_HOME = previousAgents
    rmSync(home, { recursive: true, force: true })
    rmSync(agents, { recursive: true, force: true })
  }
})

await test('POST /api/create accepts supporting files like the create tool', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsc-route-'))
  const agents = mkdtempSync(join(tmpdir(), 'dsc-route-agents-'))
  const previousDsh = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = home
  process.env.DSH_AGENTS_HOME = agents
  try {
    const { deps } = memoryDeps()
    let route
    const ctx = {
      get: name => (name === 'webServer'
        ? { register(value) { route = value; return () => {} } }
        : undefined),
    }
    const dispose = registerRoutes(ctx, deps, '0.1.0')
    assert.equal(route?.path, '/dsh-skill-manager')
    const payload = JSON.stringify({
      name: 'route-demo',
      description: 'route demo',
      body: '# body',
      files: [{ path: 'references/a.md', content: 'A' }],
    })
    const req = Readable.from([Buffer.from(payload)])
    req.method = 'POST'
    req.url = '/dsh-skill-manager/api/create'
    req.headers = { 'content-type': 'application/json', host: '127.0.0.1:13129' }
    let status = 0
    let raw = ''
    const res = {
      writeHead(code) { status = code },
      end(chunk) {
        if (chunk !== undefined && chunk !== null) {
          raw += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        }
      },
    }
    await route.handler(req, res)
    const parsed = JSON.parse(raw)
    assert.equal(status, 200)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.value.name, 'route-demo')
    assert.equal(readFileSync(join(home, 'skills', 'route-demo', 'references', 'a.md'), 'utf8'), 'A')
    dispose()
  } finally {
    process.env.DSH_HOME = previousDsh
    process.env.DSH_AGENTS_HOME = previousAgents
    rmSync(home, { recursive: true, force: true })
    rmSync(agents, { recursive: true, force: true })
  }
})

await test('ClawHub search reference parser handles absolute and relative canonical URLs', () => {
  assert.deepEqual(searchReferenceOf({ install: { reference: 'awspace/pdf' } }), { owner: 'awspace', slug: 'pdf' })
  assert.deepEqual(searchReferenceOf({ canonicalUrl: '/awspace/skills/pdf' }), { owner: 'awspace', slug: 'pdf' })
  assert.deepEqual(searchReferenceOf({ canonicalUrl: 'https://clawhub.ai/awspace/skills/pdf' }), { owner: 'awspace', slug: 'pdf' })
  assert.deepEqual(searchReferenceOf({ owner: { handle: 'thcjp' }, slug: 'pdf' }), { owner: 'thcjp', slug: 'pdf' })
  assert.equal(searchReferenceOf({ canonicalUrl: 'https://example.com/no-match' }), undefined)
})

await test('groups support CRUD, ordering, assignment and ungrouping on delete', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsc-groups-'))
  const agents = mkdtempSync(join(tmpdir(), 'dsc-groups-agents-'))
  const previousDsh = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = home
  process.env.DSH_AGENTS_HOME = agents
  try {
    const { deps, store } = memoryDeps()
    await createSkill(deps, { name: 'group-demo', description: 'demo', body: '# body' })
    let state = await createGroup(deps, { name: ' 写作 ' })
    const writingId = state.groups[0].id
    assert.equal(state.groups[0].name, '写作')
    await assert.rejects(createGroup(deps, { name: '写作' }), error => error.code === 'conflict')
    await assert.rejects(createGroup(deps, { name: '未分组' }), error => error.code === 'invalid_group_name')
    await assert.rejects(createGroup(deps, { name: 'x'.repeat(41) }), error => error.code === 'invalid_group_name')
    state = await createGroup(deps, { name: '开发' })
    const devId = state.groups.find(group => group.name === '开发').id
    assert.deepEqual(state.groups.map(group => group.name), ['写作', '开发'])
    state = await renameGroup(deps, { id: devId, name: '工程' })
    assert.deepEqual(state.groups.map(group => group.name), ['写作', '工程'])
    state = await moveGroup(deps, { id: devId, direction: 'up' })
    assert.deepEqual(state.groups.map(group => group.name), ['工程', '写作'])
    state = await moveGroup(deps, { id: devId, direction: 'up' })
    assert.deepEqual(state.groups.map(group => group.name), ['工程', '写作'])
    state = await assignSkillGroup(deps, { name: 'group-demo', groupId: devId })
    assert.equal(state.assignments['group-demo'], devId)
    const withGroups = await stateOf(deps)
    assert.equal(withGroups.groups.groups.length, 2)
    assert.equal(withGroups.groups.assignments['group-demo'], devId)
    await deleteSkill(deps, 'group-demo')
    assert.equal('group-demo' in store.groupsState().assignments, false)

    await createSkill(deps, { name: 'group-demo', description: 'demo', body: '# body' })
    await store.putInstall({
      key: 'owner/catalog-group-demo',
      name: 'group-demo',
      version: '1.0.0',
      installedAt: Date.now(),
      files: [],
    })
    await assignSkillGroup(deps, { name: 'group-demo', groupId: devId })
    await uninstallFromCatalog(deps, { owner: 'owner', slug: 'catalog-group-demo' })
    assert.equal('group-demo' in store.groupsState().assignments, false)

    state = await assignSkillGroup(deps, { name: 'other-demo', groupId: writingId })
    state = await deleteGroup(deps, { id: writingId })
    assert.deepEqual(state.groups.map(group => group.name), ['工程'])
    assert.equal('other-demo' in state.assignments, false)
    assert.equal(state.assignments['group-demo'] ?? null, null)

    const readonly = new SkillStore({})
    await assert.rejects(
      createGroup({ ctx: {}, store: readonly }, { name: '不可写' }),
      error => error.code === 'policy_unavailable',
    )
    await assert.rejects(assignSkillGroup(deps, { name: '../bad', groupId: null }), error => error.code === 'invalid_name')
    await assert.rejects(assignSkillGroup(deps, { name: 'other-demo', groupId: 'missing' }), error => error.code === 'not_found')
    await assert.rejects(moveGroup(deps, { id: devId, direction: 'left' }), error => error.code === 'invalid_direction')
  } finally {
    process.env.DSH_HOME = previousDsh
    process.env.DSH_AGENTS_HOME = previousAgents
    rmSync(home, { recursive: true, force: true })
    rmSync(agents, { recursive: true, force: true })
  }
})

await test('group HTTP routes expose create, rename, move, assign and delete', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsc-group-routes-'))
  const agents = mkdtempSync(join(tmpdir(), 'dsc-group-routes-agents-'))
  const previousDsh = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = home
  process.env.DSH_AGENTS_HOME = agents
  try {
    const { deps } = memoryDeps()
    let route
    const ctx = {
      get: name => (name === 'webServer'
        ? { register(value) { route = value; return () => {} } }
        : undefined),
    }
    const dispose = registerRoutes(ctx, deps, '0.1.0')
    let result = await postJson(route, '/api/groups/create', { name: '文档' })
    assert.equal(result.status, 200)
    assert.equal(result.json.ok, true)
    const firstId = result.json.value.groups[0].id
    result = await postJson(route, '/api/groups/create', { name: '工程' })
    const secondId = result.json.value.groups[1].id
    result = await postJson(route, '/api/groups/rename', { id: secondId, name: '研发' })
    assert.deepEqual(result.json.value.groups.map(group => group.name), ['文档', '研发'])
    result = await postJson(route, '/api/groups/move', { id: secondId, direction: 'up' })
    assert.deepEqual(result.json.value.groups.map(group => group.name), ['研发', '文档'])
    result = await postJson(route, '/api/groups/assign', { name: 'grilling', groupId: secondId })
    assert.equal(result.json.value.assignments['grilling'], secondId)
    result = await postJson(route, '/api/groups/assign', { name: 'grilling', groupId: null })
    assert.equal('grilling' in result.json.value.assignments, false)
    result = await postJson(route, '/api/groups/assign', { name: 'grilling', groupId: firstId })
    result = await postJson(route, '/api/groups/delete', { id: firstId })
    assert.deepEqual(result.json.value.groups.map(group => group.name), ['研发'])
    assert.equal('grilling' in result.json.value.assignments, false)
    result = await postJson(route, '/api/groups/create', { name: '' })
    assert.equal(result.status, 400)
    assert.equal(result.json.ok, false)
    assert.equal(result.json.error.code, 'invalid_group_name')
    dispose()
  } finally {
    process.env.DSH_HOME = previousDsh
    process.env.DSH_AGENTS_HOME = previousAgents
    rmSync(home, { recursive: true, force: true })
    rmSync(agents, { recursive: true, force: true })
  }
})

await test('plugin identifiers and client features stay consistent', () => {
  assert.equal(PLUGIN_NAME, 'dsh-skill-manager')
  assert.equal(PROVIDER_NAME, 'dsh-skill-manager')
  assert.equal(ROUTE_PREFIX, '/dsh-skill-manager')
  assert.equal(PANEL_ID, 'dsh-skill-manager')
  assert.equal(CREATOR_SKILL_NAME, 'skill-manager-creator')
  assert.equal(CREATE_TOOL_NAME, 'skill_manager_create')
  assert.equal(skillCenterDomain.name, 'dsh_skill_manager')
  assert.equal(skillCenterDomain.version, 1)

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, '@snlwyyd-spec/dsh-skill-manager')
  assert.equal(pkg.version, '0.1.0')

  const client = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8')
  assert.match(client, /id:\s*"@snlwyyd-spec\/dsh-skill-manager"/)
  assert.match(client, /var ROUTE_PREFIX = "\/dsh-skill-manager";/)
  assert.match(client, /var PANEL_ID = "dsh-skill-manager";/)
  assert.ok(client.includes('dsh-skill-manager:view'))
  assert.ok(client.includes('dsh-skill-manager:grouping'))
  assert.ok(client.includes('/api/groups/create'))
  assert.ok(client.includes('/api/groups/assign'))
  const clientSource = readFileSync(new URL('../src/client/index.tsx', import.meta.url), 'utf8')
  assert.ok(clientSource.includes('卡片视图'))
  assert.ok(clientSource.includes('按分组'))
  assert.ok(clientSource.includes('function SkillCard'))
  assert.ok(clientSource.includes('function GroupMenu'))

  const creatorDoc = readFileSync(
    new URL('../skills/skill-manager-creator/SKILL.md', import.meta.url),
    'utf8',
  )
  assert.match(creatorDoc, /^name: skill-manager-creator$/m)
  assert.match(creatorDoc, /skill_manager_create/)
  assert.match(creatorDoc, /\$DSH_HOME\/skills/)
  assert.match(creatorDoc, /The returned `path` is the installed `SKILL\.md` file/)

  let capturedTool
  registerCreateTool({ get: name => (name === 'tools'
    ? { register(definition) { capturedTool = definition; return () => {} } }
    : undefined) }, {})
  assert.ok(capturedTool)
  assert.match(capturedTool.description, /\$DSH_HOME\/skills/)
  assert.match(capturedTool.description, /The returned path is the created SKILL\.md file/)
})

if (failures.length > 0) {
  console.error(`\n${failures.length} test(s) failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\n${passed} test(s) passed`)
