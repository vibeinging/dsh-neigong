/** DSH Neigong branding inside the host's empty-conversation headline slot. */
import { EntMark } from './mark.tsx'

/** Give the brand slot the composer's width and hide the adjacent host headline. */
export const HERO_TITLE_CSS = `
span:has(> [data-slot='conversation.hero.brand.mark'] > [data-ent-hero]) {
  flex: 1 1 100%;
  min-width: 0;
}
span:has(> [data-slot='conversation.hero.brand.mark'] > [data-ent-hero]) + span {
  display: none;
}
[data-ent-hero] {
  display: grid;
  justify-items: center;
  gap: clamp(14px, 2.2vh, 22px);
  width: 100%;
  min-width: 0;
}
[data-ent-hero-mark] {
  display: inline-grid;
  place-items: center;
  color: var(--dsw-alias-label-primary);
  opacity: 0.92;
}
@keyframes ent-mark-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.52; }
}
@media (prefers-reduced-motion: no-preference) {
  [data-ent-hero] [data-ent-mark-axis],
  [data-ent-hero] [data-ent-mark-dot] {
    animation: ent-mark-breathe 3.8s ease-in-out infinite;
  }
}
[data-ent-hero-title] {
  text-align: center;
  color: var(--dsw-alias-label-primary);
  font-size: clamp(1.5rem, 2.4vw, 2rem);
  line-height: 1.3;
  font-weight: 600;
  letter-spacing: -0.025em;
  text-wrap: balance;
}
`

function taskQuestion(hour: number): string {
  if (hour < 5 || hour >= 23) return '还有要处理的吗'
  if (hour >= 18) return '今晚要处理什么呢'
  return '今天要处理什么呢'
}

export function EntHero() {
  return (
    <span data-ent-hero>
      <span data-ent-hero-mark>
        <EntMark size={48} />
      </span>
      <span role="heading" aria-level={1} data-ent-hero-title>{taskQuestion(new Date().getHours())}</span>
    </span>
  )
}
