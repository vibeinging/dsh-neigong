import type { ModelProviderGroup, ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'

/**
 * Put the account and official providers first, preserving every other relative order.
 * Keep the saved route selected when the enterprise default is the only model.
 * @param groups - Provider groups in catalog order.
 * @returns a sorted copy; model order within each group is unchanged.
 */
export function pickerGroups(groups: readonly ModelProviderGroup[], current: ModelSelection | null): ModelProviderGroup[] {
  return groups.toSorted((left, right) =>
    (left.id === 'deepseek-account' ? 0 : left.id === 'deepseek-official' ? 1 : 2)
      - (right.id === 'deepseek-account' ? 0 : right.id === 'deepseek-official' ? 1 : 2))
    .map(group => {
      if (group.id !== 'dsh-neigong' || group.models.length !== 2) return group
      const alias = group.models.find(model => model.id === '@enterprise-default')
      const model = group.models.find(model => model.id !== '@enterprise-default')
      if (!alias || !model) return group
      const pinned = current?.provider === group.id && current.model === model.id
      return { ...group, models: [pinned ? model : { ...alias, name: model.name }] }
    })
}
