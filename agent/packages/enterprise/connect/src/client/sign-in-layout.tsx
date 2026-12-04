import type { ReactNode } from 'react'
import css from './app-store.module.css'
import { BrandMark } from './brand-mark.js'

export function SignInLayout({ children }: { children: ReactNode }) {
  return <section className={css.entryPage} data-ent-workbench>
    <div className={css.entryLayout}>
      <header className={css.entryBrand}>
        <BrandMark size={44} className={css.entryMark} />
        <div className={css.entryTitles}>
          <span className={css.entryWordmark}>内功台</span>
          <span className={css.entrySubtitle}>基于 DSH · 企业自己的 AI 工作台</span>
        </div>
      </header>
      <div className={css.entryCard}>
        {children}
      </div>
    </div>
  </section>
}
