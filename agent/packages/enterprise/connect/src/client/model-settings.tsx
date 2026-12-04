import type { ReactNode } from 'react'
import {
  Button, IconLayersOutlineMedium,
  IconRefreshOutlineRegular, StateDot, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { OverviewSnapshot } from '../overview.js'
import css from './enterprise-settings.module.css'
import modelsCSS from './model-settings.module.css'

function modelStatus({ data, failed, failure }: OverviewSnapshot) {
  if (failed) {
    if (failure?.reason === 'auth') {
      return { label: '未连接', hint: '连接企业账号后可查看已授权的模型。' }
    }
    return { label: '读取失败', hint: '请重试，或在「企业连接」里检查服务器地址。' }
  }
  if (!data) return { label: '正在读取', hint: '' }
  if (data.model_error === 'auth') {
    return { label: '登录失效', hint: '请重新连接企业账号。' }
  }
  if (data.model_error === 'denied') {
    return { label: '暂无权限', hint: '请联系企业管理员为此账号开通模型权限。' }
  }
  if (data.model_error === 'quota_expired') {
    return { label: '额度已过期', hint: '请联系企业管理员更新模型额度。' }
  }
  if (data.model_error === 'unavailable') {
    return { label: '读取失败', hint: '暂时无法读取企业模型列表，请重试。' }
  }
  if (data.models.length === 0) {
    return { label: '暂无可用模型', hint: '请联系企业管理员上架模型或确认模型的授权范围。' }
  }
  return { label: `${data.models.length} 个已授权`, hint: '' }
}

export function EnterpriseModelsSettings({ state, refresh, connection }: {
  state: OverviewSnapshot
  refresh: () => void
  connection: ReactNode
}) {
  const status = modelStatus(state)
  const models = state.failed ? [] : state.data?.models ?? []
  const needsLogin = state.failed ? state.failure?.reason === 'auth' : state.data?.model_error === 'auth'
  return <div className={modelsCSS.layout} data-ent-model-settings>
    <section className={css.card} aria-labelledby="ent-enterprise-model-heading">
      <div className={css.row}>
        <div className={css.identity}>
          <span className={css.tile}><IconLayersOutlineMedium size={18} aria-hidden="true" /></span>
          <div className={css.copy}>
            <h3 id="ent-enterprise-model-heading">企业模型</h3>
            <p>由企业管理员统一配置和授权。</p>
          </div>
        </div>
        <Button size="sm" aria-label="刷新企业模型" title="刷新企业模型"
          disabled={state.busy} onClick={refresh}
          icon={state.busy ? <StateDot state="ongoing" /> : <IconRefreshOutlineRegular size={16} aria-hidden="true" />} />
      </div>
      <div className={modelsCSS.status} role="status">
        <Tag tone={models.length > 0 ? 'success' : 'neutral'}>{status.label}</Tag>
        {status.hint && <p className={css.hint}>{status.hint}</p>}
      </div>
      {models.length > 0 && <ul className={modelsCSS.list} aria-label="已授权的企业模型">
        {models.map(model => <li key={model}>
          <span>{model}</span>
          {model === state.data?.default_model && <Tag tone="neutral">企业默认</Tag>}
        </li>)}
      </ul>}
      {needsLogin && connection}
    </section>
  </div>
}
