/** Credentials submitted once to the enterprise server shown on the account form. */
export interface AccountRequest {
  mode: 'login' | 'register' | 'trial'
  base: string
  username: string
  password: string
  invite_code?: string
  display_name?: string
  trial_code?: string
}

/** Public demo credentials advertised by a sandbox server's /api/auth/methods endpoint. */
export interface DemoAuthInfo {
  username: string
  password: string
  reset?: string
  trial_code_required?: boolean
  trial_budget_yuan?: number
  group_passcode_enabled?: boolean
  feishu_qr_url?: string
  wechat_qr_url?: string
  wechat_tip?: string
}

/** Auth methods advertised by the enterprise server's /api/auth/methods endpoint. */
export interface AuthMethodsInfo {
  ldap: boolean
  oidc: { name: string } | null
  demo?: DemoAuthInfo | null
}

/** Browser-based device login challenge returned to the client UI while awaiting user approval. */
export interface BrowserLoginStart {
  id: string
  user_code: string
  verification_uri_complete: string
  expires_in?: number
}

/** Outcome of an authentication or logout action surfaced to the client UI. */
export interface AccountCommandResult {
  kind: 'success' | 'error'
  text: string
  /** Set when /api/auth/register created the account but device approval failed afterwards. */
  registered?: boolean
}

/** Public Remote-boundary types of the enterprise connect plugin. */
export interface DocumentConnectionRequest {
  owner: string
  source: 'feishu-docs' | 'tencent-docs'
  connect?: boolean
  disconnect?: boolean
  cancel?: boolean
}

/** 任意 JSON 值：给 Remote 边界一个具体的、公开导出的类型（分析器拒绝裸 any / unknown）。 */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** Mission scenario presets supported when creating a Creative Mode project session. */
export type FieldEngineerMissionId = 'general' | 'upgrade-app' | 'build-app' | 'custom-plugin' | 'screen-scout' | 'connect-system'
