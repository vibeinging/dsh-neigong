# Seed real legacy enterprise org, roles, private projects, private issues, and locked user in Redmine 6.
require 'json'

if Tracker.count == 0
  Redmine::DefaultData::Loader.load('en')
end

Setting.rest_api_enabled = 1
Setting.login_required = 1

admin = User.find_by!(login: 'admin')
admin.update_column(:must_change_passwd, false) if admin.respond_to?(:must_change_passwd)
admin_key = admin.api_key

role_mgr = Role.find_or_initialize_by(name: 'Dept Manager')
role_mgr.issues_visibility = 'all'
role_mgr.permissions = [
  :view_issues, :add_issues, :edit_issues, :delete_issues,
  :add_issue_notes, :view_private_notes, :set_issues_private, :set_own_issues_private
]
role_mgr.save!

role_dev = Role.find_or_initialize_by(name: 'Project Member')
role_dev.issues_visibility = 'default'
role_dev.permissions = [
  :view_issues, :add_issues, :edit_issues, :add_issue_notes, :set_own_issues_private
]
role_dev.save!

role_viewer = Role.find_or_initialize_by(name: 'ReadOnly Auditor')
role_viewer.issues_visibility = 'default'
role_viewer.permissions = [:view_issues]
role_viewer.save!

def ensure_user(login, mail, first, last, status)
  u = User.find_by(login: login)
  unless u
    u = User.new(login: login, firstname: first, lastname: last, mail: mail)
    u.password = 'LegacyPass123!'
    u.password_confirmation = 'LegacyPass123!'
    u.must_change_passwd = false
    u.save!
  end
  u.update_column(:status, status)
  u
end

u_alice = ensure_user('legacy_emp_001', 'alice@acme.local', 'Alice', 'East', User::STATUS_ACTIVE)
u_bob   = ensure_user('legacy_emp_002', 'bob@acme.local',   'Bob',   'Finance', User::STATUS_ACTIVE)
u_carol = ensure_user('legacy_mgr_003', 'carol@acme.local', 'Carol', 'Manager', User::STATUS_ACTIVE)
u_dave  = ensure_user('legacy_viewer_004', 'dave@acme.local', 'Dave', 'Auditor', User::STATUS_ACTIVE)
u_eve   = ensure_user('legacy_resigned_005', 'eve@acme.local', 'Eve', 'Resigned', User::STATUS_LOCKED)

tracker = Tracker.first
status_new = IssueStatus.first
priority_normal = IssuePriority.find_by(is_default: true) || IssuePriority.first

def ensure_project(identifier, name, tracker)
  p = Project.find_by(identifier: identifier)
  unless p
    p = Project.new(identifier: identifier, name: name, is_public: false, enabled_module_names: ['issue_tracking'])
    p.trackers = [tracker]
    p.save!
  end
  p
end

p_east    = ensure_project('proj-east', '华东机密研发项目', tracker)
p_finance = ensure_project('proj-finance', '财务合规风控项目', tracker)
p_shared  = ensure_project('proj-shared', '跨部门联合交付项目', tracker)

def ensure_member(project, user, role)
  m = Member.find_by(project_id: project.id, user_id: user.id)
  unless m
    m = Member.new(project: project, principal: user)
    m.roles = [role]
    m.save!
  end
end

ensure_member(p_east, u_alice, role_dev)
ensure_member(p_east, u_carol, role_mgr)
ensure_member(p_east, u_eve, role_dev)

ensure_member(p_finance, u_bob, role_dev)
ensure_member(p_finance, u_carol, role_mgr)

ensure_member(p_shared, u_alice, role_dev)
ensure_member(p_shared, u_bob, role_dev)
ensure_member(p_shared, u_carol, role_mgr)
ensure_member(p_shared, u_dave, role_viewer)

def ensure_issue(project, author, assigned_to, subject, is_private, tracker, status, priority)
  iss = Issue.find_by(project_id: project.id, subject: subject)
  unless iss
    iss = Issue.new(
      project: project,
      tracker: tracker,
      status: status,
      priority: priority,
      author: author,
      assigned_to: assigned_to,
      subject: subject,
      description: "Seeded legacy ticket for #{subject}",
      is_private: is_private
    )
    iss.save!
  end
  iss
end

i_east         = ensure_issue(p_east, u_alice, u_alice, '华东芯片产线核心算法升级', false, tracker, status_new, priority_normal)
i_finance      = ensure_issue(p_finance, u_bob, u_bob, 'Q4 薪酬与税务稽核底稿', false, tracker, status_new, priority_normal)
i_shared_pub   = ensure_issue(p_shared, u_carol, u_carol, '跨部门上线里程碑计划（公开）', false, tracker, status_new, priority_normal)
i_shared_alice = ensure_issue(p_shared, u_alice, u_alice, '华东大客户底价让利审批（Alice私密）', true, tracker, status_new, priority_normal)
i_shared_bob   = ensure_issue(p_shared, u_bob, u_bob, '财务异常流水排查（Bob私密）', true, tracker, status_new, priority_normal)

out = {
  admin_api_key: admin_key,
  alice_api_key: u_alice.api_key,
  dave_api_key: u_dave.api_key,
  projects: { east: p_east.id, finance: p_finance.id, shared: p_shared.id },
  issues: {
    east: i_east.id,
    finance: i_finance.id,
    shared_public: i_shared_pub.id,
    shared_alice_private: i_shared_alice.id,
    shared_bob_private: i_shared_bob.id
  }
}
puts 'SEED_JSON=' + JSON.generate(out)
