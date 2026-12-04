/** Support entry in General Settings. */
import { Button, IconPaperPlaneOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { AccountSectionInjected } from './AccountSection.tsx'

/** Open the feedback form from Settings. @param props - localized label and feedback action. @returns feedback button. */
export function FeedbackRow({ t, contactUs }: PropsLocale<'settings.account'> & Pick<AccountSectionInjected, 'contactUs'>) {
  return <div><Button variant="outline" icon={<IconPaperPlaneOutlineMedium size={16} />} onClick={contactUs}>{t('contactUs')}</Button></div>
}
