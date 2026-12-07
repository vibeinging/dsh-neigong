/** 后台页面按权限出现，选中时加载相应组件。 */
import { lazy, type ComponentType } from "react";
import type { PageKey } from "../lib/page-meta";

const AdminDashboard = lazy(() => import("./admin/dashboard"));
const AdminUsers = lazy(() => import("./admin/users"));
const AdminRoles = lazy(() => import("./admin/roles"));
const AdminProviders = lazy(() => import("./admin/providers"));
const AdminStats = lazy(() => import("./admin/overview"));
const AdminAudit = lazy(() => import("./admin/audit"));
const AdminPlugins = lazy(() => import("./admin/plugins"));
const AdminConnections = lazy(() => import("./admin/connections"));
const AdminReview = lazy(() => import("./admin/review"));
const AdminDistribution = lazy(() => import("./admin/distribution"));
const AdminBrand = lazy(() => import("./admin/brand"));
const AdminAuth = lazy(() => import("./admin/auth"));
const AdminIM = lazy(() => import("./admin/im-channels"));
const AdminProactive = lazy(() => import("./admin/proactive"));

export const PAGE_COMPONENTS: Partial<Record<PageKey, ComponentType>> = {
  "admin-dashboard": AdminDashboard,
  "admin-departments": lazy(() => import("./admin/departments")),
  "admin-users": AdminUsers,
  "admin-roles": AdminRoles,
  "admin-providers": AdminProviders,
  "admin-stats": AdminStats,
  "admin-audit": AdminAudit,
  "admin-plugins": AdminPlugins,
  "dev-connections": AdminConnections,
  "admin-review": AdminReview,
  "admin-distribution": AdminDistribution,
  "admin-brand": AdminBrand,
  "admin-auth": AdminAuth,
  "admin-im": AdminIM,
  "admin-proactive": AdminProactive,
};
