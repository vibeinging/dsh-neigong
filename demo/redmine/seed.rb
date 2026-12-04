# 初始化官方原版 Redmine 6（中文企业环境 + 真实多项目/甘特图/日历/Wiki/私有项目保权隔离）
require 'json'
require 'date'

if Tracker.count == 0
  begin
    Redmine::DefaultData::Loader.load('zh')
  rescue StandardError
    Redmine::DefaultData::Loader.load('en')
  end
end

Setting.default_language = 'zh'
Setting.app_title = '星河科技 Redmine 6 · 项目与工单中心'
Setting.welcome_text = <<~MD
  欢迎进入 **星河科技 Redmine 6（官方原版，零源码修改）**。

  本实例已通过 **内功台（DSH Neigong）** 接入：
  - 网关侧开启 **L3 员工本人身份映射 + `X-Redmine-Switch-User` 代理切人**，完整保留 Redmine 原生私有项目与只读角色权限；
  - 公开项目（供应链采购、IT 运维服务台）可直接免登浏览项目列表、工单、**甘特图**、**日历**与 **Wiki**；
  - 私有项目 **「Q4 财务合规与差旅审计」** 仅管理员与财务部 `chen.yi` 可见——在内功台分别以 **陈一（财务部）** 与 **刘洋（IT 部）** 身份打开工作台 `/a/redmine-workbench`，即可直观验真原生权限隔离！
  - 返回内功台管理后台：[https://neigong.mediaprogram.cn](https://neigong.mediaprogram.cn)
MD
Setting.rest_api_enabled = 1
Setting.login_required = 0
Setting.self_registration = '0'

admin = User.find_by!(login: 'admin')
admin.update_column(:must_change_passwd, false) if admin.respond_to?(:must_change_passwd)
admin.update_column(:language, 'zh')
admin_key = admin.api_key

# 角色：部门负责人 / 项目成员 / 只读访客（确保匿名与只读角色权限清晰）
role_mgr = Role.find_or_initialize_by(name: '部门负责人')
role_mgr.issues_visibility = 'all'
role_mgr.permissions = [
  :view_issues, :add_issues, :edit_issues, :delete_issues,
  :add_issue_notes, :view_private_notes, :set_issues_private, :set_own_issues_private,
  :view_time_entries, :log_time, :view_gantt, :view_calendar, :view_wiki_pages, :edit_wiki_pages,
  :manage_news, :view_news, :view_documents
]
role_mgr.save!

role_member = Role.find_or_initialize_by(name: '项目成员')
role_member.issues_visibility = 'default'
role_member.permissions = [
  :view_issues, :add_issues, :edit_issues, :add_issue_notes, :set_own_issues_private,
  :view_time_entries, :log_time, :view_gantt, :view_calendar, :view_wiki_pages,
  :view_news, :view_documents
]
role_member.save!

role_readonly = Role.find_or_initialize_by(name: '只读观察员')
role_readonly.issues_visibility = 'default'
role_readonly.permissions = [:view_issues, :view_time_entries, :view_gantt, :view_calendar, :view_wiki_pages, :view_news, :view_documents]
role_readonly.save!

# 匿名用户（免登录浏览公开项目：问题、甘特图、日历、Wiki、动态）
anon = Role.anonymous
anon.permissions = (anon.permissions + [:view_issues, :view_time_entries, :view_gantt, :view_calendar, :view_wiki_pages, :view_news, :view_documents]).uniq
anon.save!

non_member = Role.non_member
non_member.permissions = (non_member.permissions + [:view_issues, :view_time_entries, :view_gantt, :view_calendar, :view_wiki_pages, :view_news, :view_documents]).uniq
non_member.save!

def ensure_user(login, mail, first, last)
  u = User.find_by(login: login)
  unless u
    u = User.new(login: login, firstname: first, lastname: last, mail: mail, language: 'zh')
    u.password = 'XingheDemo2026!'
    u.password_confirmation = 'XingheDemo2026!'
    u.must_change_passwd = false
    u.save!
  end
  u.update_column(:status, User::STATUS_ACTIVE)
  u
end

u_zhao  = ensure_user('zhao.lei',     'zhao.lei@xinghe.local',     '磊',   '赵')
u_sun   = ensure_user('sun.yue',      'sun.yue@xinghe.local',      '悦',   '孙')
u_zheng = ensure_user('zheng.xiaoyu', 'zheng.xiaoyu@xinghe.local', '小雨', '郑')
u_lin   = ensure_user('lin.na',       'lin.na@xinghe.local',       '娜',   '林')
u_zhou  = ensure_user('zhou.hang',    'zhou.hang@xinghe.local',    '航',   '周')
u_he    = ensure_user('he.jing',      'he.jing@xinghe.local',      '静',   '何')
u_chen  = ensure_user('chen.yi',      'chen.yi@xinghe.local',      '一',   '陈')
u_wu    = ensure_user('wu.min',       'wu.min@xinghe.local',       '敏',   '吴')
u_liu   = ensure_user('liu.yang',     'liu.yang@xinghe.local',     '洋',   '刘')
u_xu    = ensure_user('xu.nuo',       'xu.nuo@xinghe.local',       '诺',   '许')

trackers = Tracker.order(:position).to_a
t_bug     = trackers[0]
t_feature = trackers[1] || t_bug
t_support = trackers[2] || t_bug

statuses = IssueStatus.order(:position).to_a
st_new      = statuses[0]
st_progress = statuses[1] || st_new
st_resolved = statuses[2] || st_progress

prios = IssuePriority.order(:position).to_a
pr_normal = prios.find(&:is_default) || prios[1] || prios[0]
pr_high   = prios[2] || pr_normal
pr_urgent = prios[3] || pr_high

modules = %w[issue_tracking time_tracking news documents wiki calendar gantt]

def ensure_project(identifier, name, desc, is_public, trackers, modules)
  p = Project.find_by(identifier: identifier)
  unless p
    p = Project.new(
      identifier: identifier,
      name: name,
      description: desc,
      is_public: is_public,
      enabled_module_names: modules
    )
    p.trackers = trackers
    p.save!
  end
  p
end

p_proc = ensure_project(
  'xinghe-procurement',
  '供应链采购与库存改造',
  '星河科技核心物料采购、安全库存预警、供应商比价风控与内功台受控审批流改造项目（公开项目）。',
  true, trackers, modules
)
p_fin = ensure_project(
  'xinghe-finance',
  'Q4 财务合规与差旅审计（机密）',
  '仅财务部（何静、陈一）与平台管理员可见的私有合规审计项目，用于实景演示内功台 L3 身份切人隔离。',
  false, trackers, modules
)
p_it = ensure_project(
  'xinghe-it-ops',
  '企业 IT 服务台与运维工单',
  '星河科技 IT 基础设施、VPN 证书排障、新员工入职交付与内部系统接入工单中心（公开项目）。',
  true, trackers, modules
)

def ensure_member(project, user, role)
  m = Member.find_by(project_id: project.id, user_id: user.id)
  unless m
    m = Member.new(project: project, principal: user)
    m.roles = [role]
    m.save!
  end
end

# 成员与真实角色分配（体现私有项目隔离 + 只读权限差异）
ensure_member(p_proc, u_lin,   role_mgr)
ensure_member(p_proc, u_zhou,  role_member)
ensure_member(p_proc, u_zhao,  role_member)
ensure_member(p_proc, u_sun,   role_member)
ensure_member(p_proc, u_xu,    role_readonly)

# 机密财务项目：仅何静、陈一、许诺（法务只读）可见；刘洋 / 周航 / 郑小雨 不可见！
ensure_member(p_fin, u_he,   role_mgr)
ensure_member(p_fin, u_chen, role_member)
ensure_member(p_fin, u_xu,   role_readonly)

# IT 运维项目：刘洋负责、研发成员参与、新人郑小雨为只读观察员
ensure_member(p_it, u_liu,   role_mgr)
ensure_member(p_it, u_zhao,  role_member)
ensure_member(p_it, u_sun,   role_member)
ensure_member(p_it, u_zheng, role_readonly)
ensure_member(p_it, u_wu,    role_member)

today = Date.today

def ensure_issue(project:, author:, assigned_to:, subject:, desc:, tracker:, status:, priority:, start_offset:, due_offset:, done:, est:, is_private: false)
  iss = Issue.find_by(project_id: project.id, subject: subject)
  unless iss
    today = Date.today
    iss = Issue.new(
      project: project,
      tracker: tracker,
      status: status,
      priority: priority,
      author: author,
      assigned_to: assigned_to,
      subject: subject,
      description: desc,
      start_date: today + start_offset,
      due_date: today + due_offset,
      done_ratio: done,
      estimated_hours: est,
      is_private: is_private
    )
    iss.save!
  end
  iss
end

# 项目 1：供应链采购与库存改造（4 条工单）
i1 = ensure_issue(
  project: p_proc, author: u_lin, assigned_to: u_zhou,
  subject: '【补货预警】松下伺服电机 MTR-SV400 库存跌破安全线（余 6 台 / 安全线 25 台）',
  desc: "华东一号仓最新盘点显示 MTR-SV400 当前库存仅剩 6 台，远低于安全线 25 台。\n\n三家供应商最新报价对比：\n- 华东精工机电（优选 A+）：¥1,760/台（低于近 6 月均价 ¥1,820 达 -3.3%，交期 3 天）\n- 沪苏自动化配件（A）：¥1,815/台（交期 5 天）\n- 宏达工控贸易（B）：¥1,973/台（溢价 +8.4%，触发红标预警）\n\n建议通过内功台写前确认网关向华东精工机电下发 30 台采购请购单。",
  tracker: t_support, status: st_progress, priority: pr_urgent, start_offset: -5, due_offset: 3, done: 60, est: 16
)
ensure_issue(
  project: p_proc, author: u_zhou, assigned_to: u_lin,
  subject: '【红标风控】宏达工控贸易报价溢价 +8.4% 原因复核与供应商评级调整',
  desc: '宏达工控对核心伺服电机报价持续高于历史均价 5% 红线，需结合近 6 个月交期违约率复核年度合格供应商名录。',
  tracker: t_bug, status: st_new, priority: pr_high, start_offset: -2, due_offset: 6, done: 20, est: 8
)
ensure_issue(
  project: p_proc, author: u_zhao, assigned_to: u_sun,
  subject: '采购审批流接入内功台写前人工确认与 L3 员工身份映射',
  desc: '禁止大模型或客户端脚本直持管理员密钥，所有采购建单必须通过内功台服务端签发 X-Redmine-Switch-User 保留真实提交人归属。',
  tracker: t_feature, status: st_progress, priority: pr_high, start_offset: -8, due_offset: 5, done: 80, est: 24
)
ensure_issue(
  project: p_proc, author: u_lin, assigned_to: u_zhou,
  subject: 'Q4 苏州总装仓滚珠丝杠（SCR-BS2005）批量入库质检跟进',
  desc: '昆山精密传动 40 根上银滚珠丝杠已到达苏州总装仓，待质量工程部完成精度抽检后办理入库。',
  tracker: t_support, status: st_progress, priority: pr_normal, start_offset: -3, due_offset: 4, done: 70, est: 6
)

# 项目 2：Q4 财务合规与差旅审计（机密私有项目，3 条工单）
ensure_issue(
  project: p_fin, author: u_he, assigned_to: u_chen,
  subject: '【机密审计】华东区 Q4 差旅住宿超标与连号发票专项核验',
  desc: '对 Q4 华东销售与实施团队 142 笔差旅报销单进行自动化规则复核，重点核查一线城市超 600 元/晚住宿标准与跨单重复发票。',
  tracker: t_support, status: st_progress, priority: pr_high, start_offset: -6, due_offset: 7, done: 50, est: 20
)
ensure_issue(
  project: p_fin, author: u_chen, assigned_to: u_he,
  subject: '【机密审计】年度薪酬奖金池税务测算与异常流水底稿复核',
  desc: '仅财务经理与费用会计可见的内部税务稽核任务，验证内功台跨部门人员绝对无法通过代理或工作台越权看到本工单。',
  tracker: t_feature, status: st_new, priority: pr_urgent, start_offset: -1, due_offset: 10, done: 10, est: 32, is_private: true
)
ensure_issue(
  project: p_fin, author: u_he, assigned_to: u_chen,
  subject: '月度财务关账自动化对账脚本迁移至内功台托管凭据',
  desc: '清理财务脚本中硬编码的数据库与 API 明文密钥，统一收口至内功台加密凭据库与审计流水。',
  tracker: t_feature, status: st_progress, priority: pr_high, start_offset: -10, due_offset: 2, done: 80, est: 16
)

# 项目 3：企业 IT 服务台与运维工单（3 条工单）
ensure_issue(
  project: p_it, author: u_zhao, assigned_to: u_liu,
  subject: '华东研发部 VPN 证书过期导致远程连接报错排查',
  desc: '部分研发同事反映 macOS 端连接内网 VPN 提示 TLS 证书已过期，需刷新 CA 根证书并同步发布至企业桌面端。',
  tracker: t_bug, status: st_progress, priority: pr_urgent, start_offset: -2, due_offset: 2, done: 40, est: 6
)
ensure_issue(
  project: p_it, author: u_wu, assigned_to: u_liu,
  subject: '新入职前端工程师郑小雨笔记本、VPN 与代码库权限交付',
  desc: '完成开发机领用、企业邮箱与内功台设备码接入，Redmine 授予只读观察员角色，按最小权限原则开放 Gitea 研发仓库。',
  tracker: t_support, status: st_resolved, priority: pr_normal, start_offset: -7, due_offset: -1, done: 100, est: 4
)
ensure_issue(
  project: p_it, author: u_sun, assigned_to: u_liu,
  subject: '办公区 5F 网络打印机驱动异常与脱机队列卡死修复',
  desc: '5F 东侧惠普网络打印机出现作业卡死导致后续报销单无法打印，需重启打印假脱机服务并更新固件。',
  tracker: t_bug, status: st_new, priority: pr_normal, start_offset: 0, due_offset: 3, done: 0, est: 3
)

# 写入真实新闻公告、Wiki 首页与工时记录，让 Redmine 每个模块都丰满真实
if News.where(project: p_proc).count == 0
  News.create!(
    project: p_proc,
    author: u_lin,
    title: '供应链采购系统已完成内功台 AI 网关零改源码接入',
    summary: '无需修改 Redmine 任何源码，员工在内功台工作台与 Agent 终端中均可按本人权限实时查单与受控建单。',
    description: '即日起采购团队可通过内功台「Redmine 6 企业项目与工单控制台」实时跟踪缺货补货单与供应商红标预警，所有写操作均受服务端写前二次确认保护。'
  )
end

if p_proc.wiki && p_proc.wiki.find_page('Wiki').nil?
  page = WikiPage.new(wiki: p_proc.wiki, title: 'Wiki')
  page.content = WikiContent.new(
    author: u_lin,
    text: "# 供应链采购与库存改造 Wiki\n\n本页面运行在**官方原版 Redmine 6** 中。\n\n## 核心治理机制\n1. **零改源码**：直接运行官方 `redmine:6-alpine` 容器镜像。\n2. **L3 身份映射保权**：内功台网关通过 `X-Redmine-Switch-User` 传递真实员工账号，私有项目（如财务部机密审计）与只读角色完全沿用 Redmine 原生权限。\n3. **写前人工确认**：调用 `create_issue` 新建工单前强制在服务端挂起待人工确认，防止大模型幻觉误建单。\n"
  )
  page.save!
end

activity = TimeEntryActivity.first
if activity && TimeEntry.where(project: p_proc).count == 0
  TimeEntry.create!(
    project: p_proc,
    issue: i1,
    user: u_zhou,
    activity: activity,
    hours: 3.5,
    spent_on: today - 1,
    comments: '完成 MTR-SV400 三家供应商报价核对与溢价红标标记'
  )
end

puts 'SEED_JSON=' + JSON.generate({
  admin_api_key: admin_key,
  projects: {
    procurement: p_proc.identifier,
    finance: p_fin.identifier,
    it_ops: p_it.identifier
  },
  users: %w[admin zhao.lei sun.yue zheng.xiaoyu lin.na zhou.hang he.jing chen.yi wu.min liu.yang xu.nuo]
})
