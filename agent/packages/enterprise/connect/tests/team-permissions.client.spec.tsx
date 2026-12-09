// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { FeatureRequestDialog } from '../src/client/feature-request-dialog.js'
import { TeamPermissionsPage } from '../src/client/team-permissions-page.js'
import { isCreativePermitted } from '../src/builder-studio-client.js'
import { hasTeamPermissionConsole } from '../src/apps-client.js'

afterEach(() => cleanup())

describe('Feature Permissions & In-App Team Permission Console UI', () => {
  it('evaluates creative permission and team console visibility flags accurately', () => {
    expect(isCreativePermitted(undefined)).toBe(false)
    expect(isCreativePermitted({
      busy: false,
      failed: false,
      data: { me: { owner: 'o1', username: 'alice', department: '研发', token_prefix: 'ent_', can_creative: false }, models: [], version: '1.0' },
    })).toBe(false)
    expect(isCreativePermitted({
      busy: false,
      failed: false,
      data: { me: { owner: 'o1', username: 'alice', department: '研发', token_prefix: 'ent_', can_creative: true }, models: [], version: '1.0' },
    })).toBe(true)
    // Legacy servers omitting can_creative remain backward-compatible
    expect(isCreativePermitted({
      busy: false,
      failed: false,
      data: { me: { owner: 'o1', username: 'alice', department: '研发', token_prefix: 'ent_' }, models: [], version: '1.0' },
    })).toBe(true)

    expect(hasTeamPermissionConsole({ username: 'emp', token_prefix: 'ent_' })).toBe(false)
    expect(hasTeamPermissionConsole({ username: 'mgr', token_prefix: 'ent_', can_manage_scoped_permissions: true })).toBe(true)
    expect(hasTeamPermissionConsole({ username: 'mgr2', token_prefix: 'ent_', scoped_admin_grants: [{ id: 1 }] })).toBe(true)
  })

  it('submits and cancels employee feature requests via FeatureRequestDialog', async () => {
    const requests = [
      { id: 11, feature: 'registry.publish', reason: '排查旧 ERP', requested_days: 7, status: 'pending' as const, created_at: '2026-12-09T00:00:00Z' },
    ]
    const listRequests = vi.fn(async () => ({ requests }))
    const submitRequest = vi.fn(async () => ({ id: 12 }))
    const cancelRequest = vi.fn(async () => ({ ok: true }))
    const onChanged = vi.fn()

    render(
      <FeatureRequestDialog
        open
        initialFeature="creative.use"
        onClose={vi.fn()}
        listRequests={listRequests}
        submitRequest={submitRequest}
        cancelRequest={cancelRequest}
        onChanged={onChanged}
      />,
    )

    await waitFor(() => expect(screen.getByText('排查旧 ERP')).toBeTruthy())

    const textarea = screen.getByPlaceholderText(/例如：需要为客服小组/)
    fireEvent.change(textarea, { target: { value: '需要开发财务看板微应用' } })
    fireEvent.click(screen.getByRole('button', { name: '提交申请' }))

    await waitFor(() => {
      expect(submitRequest).toHaveBeenCalledWith({
        feature: 'creative.use',
        reason: '需要开发财务看板微应用',
        requested_days: 30,
      })
    })
    expect(onChanged).toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '撤回' }))
    await waitFor(() => expect(cancelRequest).toHaveBeenCalledWith(11))
  })

  it('renders TeamPermissionsPage scopes, grants/revokes member access, and approves pending requests', async () => {
    const loadScopes = vi.fn(async () => ({
      is_hq: false,
      pending_total: 1,
      scopes: [
        {
          scope_type: 'department' as const,
          scope_id: 10,
          scope_name: '商业化研发部',
          include_descendants: true,
          delegated_features: ['creative.use'],
          can_approve_requests: true,
          pending_requests: 1,
        },
      ],
    }))
    const loadMembers = vi.fn(async () => ({
      features: ['creative.use'],
      members: [
        {
          user_id: 20,
          username: 'mgr',
          display_name: '张经理',
          is_lead: true,
          role_ids: [],
          features: { 'creative.use': { feature: 'creative.use', allowed: true, source_type: 'user', effect: 'allow' } },
        },
        {
          user_id: 21,
          username: 'dev-li',
          display_name: '李开发',
          role_ids: [],
          features: { 'creative.use': { feature: 'creative.use', allowed: false, source_type: 'denied', effect: 'deny' } },
        },
      ],
      grants: [
        {
          id: 99,
          feature: 'creative.use',
          target_type: 'department' as const,
          target_id: 10,
          target_name: '商业化研发部',
          effect: 'allow' as const,
          include_descendants: true,
        },
      ],
    }))
    const createGrant = vi.fn(async () => ({ id: 101 }))
    const revokeGrant = vi.fn(async () => ({ ok: true }))
    const loadRequests = vi.fn(async () => ({
      requests: [
        {
          id: 55,
          user_id: 21,
          username: 'dev-li',
          display_name: '李开发',
          feature: 'creative.use',
          scope_name: '商业化研发部',
          reason: '开发数据同步工具',
          requested_days: 30,
          status: 'pending',
          created_at: '2026-12-09T00:00:00Z',
        },
      ],
    }))
    const decideRequest = vi.fn(async () => ({ id: 55, status: 'approved' }))

    render(
      <TeamPermissionsPage
        currentUserId={20}
        loadScopes={loadScopes}
        loadMembers={loadMembers}
        createGrant={createGrant}
        revokeGrant={revokeGrant}
        loadRequests={loadRequests}
        decideRequest={decideRequest}
      />,
    )

    await waitFor(() => expect(screen.getByText('李开发')).toBeTruthy())

    // Grant to team member 李开发
    fireEvent.click(screen.getByRole('button', { name: '开通' }))
    await waitFor(() => {
      expect(createGrant).toHaveBeenCalledWith(expect.objectContaining({
        feature: 'creative.use',
        target_type: 'user',
        target_id: 21,
        effect: 'allow',
        bound_scope_type: 'department',
        bound_scope_id: 10,
      }))
    })

    // Revoke existing team grant
    fireEvent.click(screen.getByRole('button', { name: '收回授权' }))
    await waitFor(() => expect(revokeGrant).toHaveBeenCalledWith(99))

    // Switch to requests tab and approve
    fireEvent.click(screen.getByRole('button', { name: /权限申请审批/ }))
    await waitFor(() => expect(screen.getByText(/开发数据同步工具/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '批准开通' }))
    await waitFor(() => {
      expect(decideRequest).toHaveBeenCalledWith(expect.objectContaining({
        id: 55,
        action: 'approve',
        days: 30,
      }))
    })
  })
})
