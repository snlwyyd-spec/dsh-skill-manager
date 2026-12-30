import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

import { isSkillName } from './frontmatter.js'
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

export const skillCenterDomain = defineDomain({
  name: 'dsh_skill_manager',
  version: 1,
  tables: {
    policy: domainTable<string, PolicyRecord>(policySchema),
    catalog_installs: domainTable<string, CatalogInstall>(catalogInstallSchema),
    icon_overrides: domainTable<string, IconOverride>(iconOverrideSchema),
    groups: domainTable<string, SkillGroupsRecord>(skillGroupsSchema),
  },
})

export interface StorageFace {
  open?: (spec: typeof skillCenterDomain) => Promise<DomainHandle>
}

export type DomainHandle = Domain<typeof skillCenterDomain>
export type PolicyTable = KvTable<string, PolicyRecord>
export type CatalogTable = KvTable<string, CatalogInstall>
export type IconTable = KvTable<string, IconOverride>
export type GroupsTable = KvTable<string, SkillGroupsRecord>

const DEFAULT_POLICY: PolicyRecord = { version: 1, disabled: [], updatedAt: 0 }
const DEFAULT_GROUPS: SkillGroupsRecord = { version: 1, groups: [], assignments: {}, updatedAt: 0 }

/** Domain-backed policy and install ledger; falls back to fail-closed read-only when storage is absent. */
export class SkillStore {
  private domain: DomainHandle | null = null
  private opening: Promise<DomainHandle | null> | null = null
  private readonly ctx: unknown
  private closed = false

  /** True when the policy could not be read; callers must treat every skill as disabled. */
  failClosed = false
  /** False when writes are refused (storage missing or unreadable). */
  writable = true
  warning: string | null = null

  constructor(ctx: unknown) {
    this.ctx = ctx
  }

  private async open(): Promise<DomainHandle | null> {
    if (this.closed) return null
    if (this.domain) return this.domain
    if (this.opening) return this.opening
    const opening = this.openOnce()
    this.opening = opening
    try {
      return await opening
    } finally {
      if (this.opening === opening) this.opening = null
    }
  }

  private async openOnce(): Promise<DomainHandle | null> {
    const face = this.ctx as {
      get?: (name: string) => unknown
      reflect?: { get?: (name: string) => unknown }
    } | null
    let facility: StorageFace | undefined
    try {
      const reflected = face?.reflect?.get?.('storageDomain')
      facility = (reflected ?? face?.get?.('storageDomain')) as StorageFace | undefined
    } catch {
      facility = undefined
    }
    if (!facility || typeof facility.open !== 'function') {
      this.writable = false
      this.failClosed = true
      this.warning = '技能策略存储不可用：当前按全部停用处理，且禁止写入。'
      return null
    }
    // A hot reload can mount the new plugin fiber before the previous store's async
    // domain.close() finishes. Storage reports "already open" during that short window;
    // retry with a small backoff so the reloaded panel does not fall into fail-closed mode.
    for (let attempt = 0; ; attempt += 1) {
      try {
        const domain = await facility.open(skillCenterDomain)
        if (this.closed) {
          await domain.close().catch(() => undefined)
          return null
        }
        this.domain = domain
        this.writable = true
        this.failClosed = false
        this.warning = null
        return domain
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/already open/i.test(message) && attempt < 5 && !this.closed) {
          await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt))
          continue
        }
        this.writable = false
        this.failClosed = true
        this.warning = `技能策略读取失败：${message}`
        return null
      }
    }
  }

  async ready(): Promise<void> {
    await this.open()
  }

  async close(): Promise<void> {
    this.closed = true
    const opening = this.opening
    if (opening) await opening.catch(() => undefined)
    const domain = this.domain
    this.domain = null
    this.opening = null
    if (typeof domain?.close === 'function') await domain.close().catch(() => undefined)
  }

  private policyTable(): PolicyTable | null {
    return this.domain ? this.domain.table('policy') : null
  }

  private catalogTable(): CatalogTable | null {
    return this.domain ? this.domain.table('catalog_installs') : null
  }

  private iconTable(): IconTable | null {
    return this.domain ? this.domain.table('icon_overrides') : null
  }

  private groupsTable(): GroupsTable | null {
    return this.domain ? this.domain.table('groups') : null
  }

  policy(): PolicyRecord {
    const stored = this.policyTable()?.get('default')
    if (!stored) return DEFAULT_POLICY
    return stored
  }

  disabledSet(): Set<string> {
    return new Set(this.policy().disabled)
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    if (!isSkillName(name)) throw Object.assign(new Error(`非法技能名：${name}`), { code: 'invalid_name' })
    await this.ready()
    const table = this.policyTable()
    if (!table || !this.writable) {
      throw Object.assign(new Error('技能策略存储不可写'), { code: 'policy_unavailable' })
    }
    const current = this.policy()
    const disabled = new Set(current.disabled)
    if (enabled) disabled.delete(name)
    else disabled.add(name)
    await table.put('default', { version: 1, disabled: [...disabled].sort(), updatedAt: Date.now() })
  }

  installs(): CatalogInstall[] {
    const table = this.catalogTable()
    if (!table) return []
    return [...table.entries()].map(([, value]) => value)
  }

  install(key: string): CatalogInstall | undefined {
    return this.catalogTable()?.get(key)
  }

  async putInstall(record: CatalogInstall): Promise<void> {
    await this.ready()
    const table = this.catalogTable()
    if (!table || !this.writable) throw Object.assign(new Error('技能账本不可写'), { code: 'policy_unavailable' })
    await table.put(record.key, record)
  }

  async deleteInstall(key: string): Promise<void> {
    await this.ready()
    const table = this.catalogTable()
    if (!table || !this.writable) return
    await table.delete(key)
  }

  iconOverride(name: string): IconOverride | undefined {
    return this.iconTable()?.get(name)
  }

  async setIconOverride(name: string, record: IconOverride): Promise<void> {
    await this.ready()
    const table = this.iconTable()
    if (!table || !this.writable) {
      throw Object.assign(new Error('技能图标存储不可写'), { code: 'policy_unavailable' })
    }
    await table.put(name, record)
  }

  async deleteIconOverride(name: string): Promise<void> {
    await this.ready()
    const table = this.iconTable()
    if (!table || !this.writable) return
    await table.delete(name)
  }

  groupsRecord(): SkillGroupsRecord {
    const stored = this.groupsTable()?.get('default')
    if (!stored) return { ...DEFAULT_GROUPS, groups: [], assignments: {} }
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
    const table = this.groupsTable()
    if (!table || !this.writable) {
      throw Object.assign(new Error('分组存储不可写'), { code: 'policy_unavailable' })
    }
    await table.put('default', {
      version: 1,
      groups: next.groups.map(group => ({ ...group })),
      assignments: { ...next.assignments },
      updatedAt: next.updatedAt,
    })
  }

  /** Remove a deleted skill's group assignment; best-effort callers may ignore failures. */
  async clearSkillGroup(skillName: string): Promise<void> {
    if (!isSkillName(skillName)) return
    await this.ready()
    const current = this.groupsRecord()
    if (!(skillName in current.assignments)) return
    const assignments = { ...current.assignments }
    delete assignments[skillName]
    await this.saveGroupsRecord({ ...current, assignments, updatedAt: Date.now() })
  }
}
