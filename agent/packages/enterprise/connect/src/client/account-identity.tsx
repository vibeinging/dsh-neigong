import { Button, IconUserOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './account-identity.module.css'

/** Present the connected enterprise account in the shared sidebar footer. */
export function EnterpriseIdentity({ username, wide, open }: {
  username?: string
  wide: boolean
  open: () => void
}) {
  return (
    <Button className={css.identity} data-ent-sidebar-account data-collapsed={!wide}
      aria-label={username ? `企业账号 ${username}` : '企业账号'} aria-haspopup="dialog" title={username || '企业账号'} onClick={open}>
      <span className={css.avatar} aria-hidden="true">
        <IconUserOutlineMedium size={18} />
      </span>
      {wide && <span className={css.name}>{username || '企业账号'}</span>}
    </Button>
  )
}
