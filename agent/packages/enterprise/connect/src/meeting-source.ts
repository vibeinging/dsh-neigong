export const meetingNames = { feishu: '飞书妙记', tencent: '腾讯会议' } as const
export type MeetingSource = keyof typeof meetingNames
export type MeetingState = 'setup' | 'authorize' | 'waiting' | 'ready' | 'install'

/** Only recording links can supply a transcript. An invitation opens a different workflow. */
export function meetingLink(input: string): { source: MeetingSource; url: string; token: string } | undefined {
  if (typeof input !== 'string' || input.length > 4096) return
  let url: URL
  try { url = new URL(input) } catch { return }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return
  if (url.hostname === 'feishu.cn' || url.hostname.endsWith('.feishu.cn')) {
    const matched = /^\/minutes\/([a-z0-9]+)\/?$/.exec(url.pathname)
    if (matched) return { source: 'feishu', url: url.href, token: matched[1] }
  }
  if (url.hostname === 'meeting.tencent.com' && /^\/(?:crm|recording|user-center\/user-record-detail-info)\/(?:[A-Za-z0-9_-]+)\/?$/.test(url.pathname)) {
    return { source: 'tencent', url: url.href, token: '' }
  }
}

export function taskMeetingSource(task: string) {
  for (const url of task.match(/https:\/\/[^\s<>"'，。；、）)\]]+/gu) ?? []) {
    const link = meetingLink(url)
    if (link) return link.source
  }
}
