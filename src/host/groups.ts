import { randomUUID } from 'node:crypto'

import { isSkillName } from './frontmatter.js'
import { fail } from './ops.js'
import type { OpsDeps } from './ops.js'
import { MAX_GROUP_NAME_LENGTH } from '../shared/types.js'
import type { SkillGroup, SkillGroupsState } from '../shared/types.js'

const RESERVED_GROUP_NAMES = new Set(['未分组', 'ungrouped'])

function requireWritable(deps: OpsDeps): void {
  if (!deps.store.writable) throw fail('policy_unavailable', '分组存储不可写')
}

function normalizeGroupName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name) throw fail('invalid_group_name', '分组名称不能为空')
  if (name.length > MAX_GROUP_NAME_LENGTH) {
    throw fail('invalid_group_name', `分组名称最多 ${MAX_GROUP_NAME_LENGTH} 个字符`)
  }
  if (RESERVED_GROUP_NAMES.has(name.toLowerCase())) {
    throw fail('invalid_group_name', `不能使用保留的分组名称：${name}`)
  }
  return name
}

function assertUniqueName(groups: SkillGroup[], name: string, exceptId?: string): void {
  const needle = name.toLowerCase()
  if (groups.some(group => group.id !== exceptId && group.name.toLowerCase() === needle)) {
    throw fail('conflict', `分组名称已存在：${name}`)
  }
}

async function save(deps: OpsDeps, groups: SkillGroup[], assignments: Record<string, string>): Promise<SkillGroupsState> {
  await deps.store.saveGroupsRecord({
    version: 1,
    groups,
    assignments,
    updatedAt: Date.now(),
  })
  return deps.store.groupsState()
}

export async function createGroup(deps: OpsDeps, input: { name: unknown }): Promise<SkillGroupsState> {
  await deps.store.ready()
  requireWritable(deps)
  const name = normalizeGroupName(input.name)
  const current = deps.store.groupsRecord()
  assertUniqueName(current.groups, name)
  const group: SkillGroup = { id: randomUUID(), name, createdAt: Date.now() }
  return save(deps, [...current.groups, group], current.assignments)
}

export async function renameGroup(deps: OpsDeps, input: { id: unknown; name: unknown }): Promise<SkillGroupsState> {
  await deps.store.ready()
  requireWritable(deps)
  const id = typeof input.id === 'string' ? input.id : ''
  const current = deps.store.groupsRecord()
  if (!current.groups.some(group => group.id === id)) throw fail('not_found', `分组不存在：${id}`)
  const name = normalizeGroupName(input.name)
  assertUniqueName(current.groups, name, id)
  const groups = current.groups.map(group => (group.id === id ? { ...group, name } : group))
  return save(deps, groups, current.assignments)
}

export async function deleteGroup(deps: OpsDeps, input: { id: unknown }): Promise<SkillGroupsState> {
  await deps.store.ready()
  requireWritable(deps)
  const id = typeof input.id === 'string' ? input.id : ''
  const current = deps.store.groupsRecord()
  if (!current.groups.some(group => group.id === id)) throw fail('not_found', `分组不存在：${id}`)
  const groups = current.groups.filter(group => group.id !== id)
  const assignments = Object.fromEntries(
    Object.entries(current.assignments).filter(([, groupId]) => groupId !== id),
  )
  return save(deps, groups, assignments)
}

export async function moveGroup(
  deps: OpsDeps,
  input: { id: unknown; direction: unknown },
): Promise<SkillGroupsState> {
  await deps.store.ready()
  requireWritable(deps)
  const id = typeof input.id === 'string' ? input.id : ''
  const direction = input.direction === 'up' || input.direction === 'down' ? input.direction : null
  if (!direction) throw fail('invalid_direction', '无效的移动方向')
  const current = deps.store.groupsRecord()
  const index = current.groups.findIndex(group => group.id === id)
  if (index < 0) throw fail('not_found', `分组不存在：${id}`)
  const target = index + (direction === 'up' ? -1 : 1)
  if (target < 0 || target >= current.groups.length) return deps.store.groupsState()
  const groups = [...current.groups]
  const [moved] = groups.splice(index, 1)
  if (!moved) return deps.store.groupsState()
  groups.splice(target, 0, moved)
  return save(deps, groups, current.assignments)
}

export async function assignSkillGroup(
  deps: OpsDeps,
  input: { name: unknown; groupId: unknown },
): Promise<SkillGroupsState> {
  await deps.store.ready()
  requireWritable(deps)
  const skillName = typeof input.name === 'string' ? input.name : ''
  if (!isSkillName(skillName)) throw fail('invalid_name', `非法技能名：${skillName}`)
  const current = deps.store.groupsRecord()
  const groupId = typeof input.groupId === 'string' && input.groupId ? input.groupId : null
  const assignments = { ...current.assignments }
  if (groupId === null) {
    delete assignments[skillName]
  } else {
    if (!current.groups.some(group => group.id === groupId)) throw fail('not_found', `分组不存在：${groupId}`)
    assignments[skillName] = groupId
  }
  return save(deps, current.groups, assignments)
}
