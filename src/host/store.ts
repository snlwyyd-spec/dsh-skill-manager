import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'

import { z } from 'zod'

import { isSkillName } from './frontmatter.js'
import { resolveDshHome } from './roots.js'
import type { SkillGroupsState } from '../shared/types.js'

export const policySchema = z.object({
  version: z.literal(1),
  disabled: z.array(z.string()),
  updatedAt: z.number(),
})

export type PolicyRecord = z.infer<typeof policySchema>

export const catalogInstallSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  installedAt: z.number(),
  files: z.array(z.object({ path: z.string().min(1), sha256: z.string().min(1) })),
  icon: z.string().min(1).optional(),
})

export type CatalogInstall = z.infer<typeof catalogInstallSchema>

export const iconOverrideSchema = z.object({
  version: z.literal(1),
  kind: z.enum(['image', 'glyph']),
  value: z.string().min(1),
  updatedAt: z.number(),
})

export type IconOverride = z.infer<typeof iconOverrideSchema>

export const skillGroupsSchema = z.object({
  version: z.literal(1),
  groups: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    createdAt: z.number(),
  })),
  assignments: z.record(z.string(), z.string()),
  updatedAt: z.number(),
})

export type SkillGroupsRecord = z.infer<typeof skillGroupsSchema>

const storeDocumentSchema = z.object({
  version: z.literal(1),
  policy: policySchema,
  catalogInstalls: z.record(z.string(), catalogInstallSchema),
  iconOverrides: z.record(z.string(), iconOverrideSchema),
  groups: skillGroupsSchema,
})

type StoreDocument = z.infer<typeof storeDocumentSchema>

const DEFAULT_POLICY: PolicyRecord = { version: 1, disabled: [], updatedAt: 0 }
const DEFAULT_GROUPS: SkillGroupsRecord = { version: 1, groups: [], assignments: {}, updatedAt: 0 }

function defaultDocument(): StoreDocument {
  return {
    version: 1,
    policy: { ...DEFAULT_POLICY, disabled: [] },
    catalogInstalls: {},
    iconOverrides: {},
    groups: { ...DEFAULT_GROUPS, groups: [], assignments: {} },
  }
}

const RETRY_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

async function renameWithRetry(from: string, to: string, attempts = 6): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt + 1 >= attempts || !RETRY_RENAME_CODES.has(code)) throw error
      await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)))
    }
  }
}

/**
 * Plugin-owned JSON state under `$DSH_HOME/skill-manager/state.json`.
 *
 * The state is intentionally independent from DSH's exclusive storage domains so plugin
 * reloads can never collide with a still-closing previous instance. Writes are serialized
 * and atomic (temp file + rename); an unreadable state file is treated as fail-closed.
 */
export class SkillStore {
  private state: StoreDocument = defaultDocument()
  private loaded = false
  private loading: Promise<void> | null = null
  private writeChain: Promise<void> = Promise.resolve()
  private closed = false
  private readonly path: string

  /** True when the policy could not be read; callers must treat every skill as disabled. */
  failClosed = false
  /** False when writes are refused (state file unreadable). */
  writable = true
  warning: string | null = null

  constructor(_ctx?: unknown) {
    this.path = join(resolveDshHome(), 'skill-manager', 'state.json')
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    if (this.loading) return this.loading
    const loading = (async () => {
      try {
        const raw = await fs.readFile(this.path, 'utf8')
        this.state = storeDocumentSchema.parse(JSON.parse(raw))
        this.failClosed = false
        this.writable = true
        this.warning = null
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.state = defaultDocument()
          this.failClosed = false
          this.writable = true
          this.warning = null
        } else {
          this.state = defaultDocument()
          this.writable = false
          this.failClosed = true
          this.warning = `技能策略读取失败：${error instanceof Error ? error.message : String(error)}`
        }
      } finally {
        this.loaded = true
      }
    })()
    this.loading = loading
    try {
      await loading
    } finally {
      if (this.loading === loading) this.loading = null
    }
  }

  async ready(): Promise<void> {
    if (this.closed) return
    await this.load()
  }

  async close(): Promise<void> {
    this.closed = true
    await this.loading?.catch(() => undefined)
    await this.writeChain.catch(() => undefined)
  }

  private assertWritable(message: string): void {
    if (!this.writable) throw Object.assign(new Error(message), { code: 'policy_unavailable' })
  }

  private async writeSnapshot(snapshot: string): Promise<void> {
    const temp = `${this.path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      await fs.mkdir(dirname(this.path), { recursive: true })
      await fs.writeFile(temp, snapshot, 'utf8')
      await renameWithRetry(temp, this.path)
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined)
      this.writable = false
      this.warning = `技能策略读取失败：${error instanceof Error ? error.message : String(error)}`
      throw Object.assign(new Error('技能配置存储不可写'), { code: 'policy_unavailable' })
    }
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2)
    const task = this.writeChain.then(() => this.writeSnapshot(snapshot))
    this.writeChain = task.catch(() => undefined)
    return task
  }

  policy(): PolicyRecord {
    return this.state.policy
  }

  disabledSet(): Set<string> {
    return new Set(this.state.policy.disabled)
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    if (!isSkillName(name)) throw Object.assign(new Error(`非法技能名：${name}`), { code: 'invalid_name' })
    await this.ready()
    this.assertWritable('技能策略存储不可写')
    const disabled = new Set(this.state.policy.disabled)
    if (enabled) disabled.delete(name)
    else disabled.add(name)
    this.state.policy = { version: 1, disabled: [...disabled].sort(), updatedAt: Date.now() }
    await this.persist()
  }

  installs(): CatalogInstall[] {
    return Object.values(this.state.catalogInstalls)
  }

  install(key: string): CatalogInstall | undefined {
    return this.state.catalogInstalls[key]
  }

  async putInstall(record: CatalogInstall): Promise<void> {
    await this.ready()
    this.assertWritable('技能账本不可写')
    this.state.catalogInstalls = { ...this.state.catalogInstalls, [record.key]: record }
    await this.persist()
  }

  async deleteInstall(key: string): Promise<void> {
    await this.ready()
    if (!(key in this.state.catalogInstalls)) return
    if (!this.writable) return
    const catalogInstalls = { ...this.state.catalogInstalls }
    delete catalogInstalls[key]
    this.state.catalogInstalls = catalogInstalls
    await this.persist()
  }

  iconOverride(name: string): IconOverride | undefined {
    return this.state.iconOverrides[name]
  }

  async setIconOverride(name: string, record: IconOverride): Promise<void> {
    await this.ready()
    this.assertWritable('技能图标存储不可写')
    this.state.iconOverrides = { ...this.state.iconOverrides, [name]: record }
    await this.persist()
  }

  async deleteIconOverride(name: string): Promise<void> {
    await this.ready()
    if (!(name in this.state.iconOverrides)) return
    if (!this.writable) return
    const iconOverrides = { ...this.state.iconOverrides }
    delete iconOverrides[name]
    this.state.iconOverrides = iconOverrides
    await this.persist()
  }

  groupsRecord(): SkillGroupsRecord {
    const stored = this.state.groups
    return {
      version: 1,
      groups: stored.groups.map(group => ({ ...group })),
      assignments: { ...stored.assignments },
      updatedAt: stored.updatedAt,
    }
  }

  groupsState(): SkillGroupsState {
    const record = this.groupsRecord()
    return {
      groups: record.groups.map(group => ({ ...group })),
      assignments: { ...record.assignments },
    }
  }

  async saveGroupsRecord(next: SkillGroupsRecord): Promise<void> {
    await this.ready()
    this.assertWritable('分组存储不可写')
    this.state.groups = {
      version: 1,
      groups: next.groups.map(group => ({ ...group })),
      assignments: { ...next.assignments },
      updatedAt: next.updatedAt,
    }
    await this.persist()
  }

  /** Remove a deleted skill's group assignment; callers may ignore failures. */
  async clearSkillGroup(skillName: string): Promise<void> {
    if (!isSkillName(skillName)) return
    await this.ready()
    const current = this.groupsRecord()
    if (!(skillName in current.assignments)) return
    this.assertWritable('分组存储不可写')
    const assignments = { ...current.assignments }
    delete assignments[skillName]
    await this.saveGroupsRecord({ ...current, assignments, updatedAt: Date.now() })
  }
}
