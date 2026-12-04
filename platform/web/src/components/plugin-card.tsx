import { Link } from "react-router";
import { Building2, Download } from "lucide-react";
import { useScoring } from "../lib/store";
import type { Plugin } from "../lib/types";
import { Badge, Card, PluginIcon, Rating, buttonCls, cardHover, cx } from "./ui";
import { useTranslation } from "react-i18next";

export function pluginPath(name: string) {
  return `/plugins/${encodeURIComponent(name)}`;
}

/**
 * 应用商店风格的应用卡：48px 大图标 + 标题/发布者，徽标收敛为「来源 + 状态」两个，
 * 底部一行只留安装数、版本（或评分）与主操作。整卡可点进详情：
 * 覆盖层链接排在内容前面，底部一行通过 relative 压在覆盖层之上。
 */
export function PluginCard({ p }: { p: Plugin }) {
  const scoring = useScoring();
  const { t } = useTranslation();
  const publisher = p.origin === "internal" ? [p.department, p.owner].filter(Boolean).join(" · ") : p.author;
  const statusBadge =
    p.status === "pending" ? (
      <Badge tone="amber">{t("status.pending")}</Badge>
    ) : p.status === "unpublished" ? (
      <Badge tone="red">{t("status.unpublished")}</Badge>
    ) : null;
  return (
    <Card className={cx("relative flex h-full flex-col p-4", cardHover)}>
      <Link to={pluginPath(p.name)} className="absolute inset-0 rounded-lg" aria-label={p.title} />
      <div className="flex gap-3.5">
        <PluginIcon name={p.name} icon={p.icon} size={48} className="rounded-xl" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold text-neutral-900">{p.title}</div>
          <div className="mt-0.5 truncate text-xs text-neutral-500">{publisher || p.name}</div>
        </div>
      </div>
      <p className="mt-3 line-clamp-2 text-sm text-neutral-700">{p.description || t("plugin.noDescription")}</p>
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {p.origin === "internal" ? (
          <Badge tone="brand">
            <Building2 size={11} /> {t("market.internal")}
          </Badge>
        ) : (
          <Badge>{t("market.community")}</Badge>
        )}
        {statusBadge}
      </div>
      <div aria-hidden className="min-h-3 flex-1" />
      <div className="relative flex items-center gap-2.5 border-t border-neutral-100 pt-3 text-xs text-neutral-600">
        <span className="inline-flex items-center gap-1 tabular-nums">
          <Download size={13} /> {p.installs}
        </span>
        {scoring.rating && p.rating !== undefined ? <Rating value={p.rating} count={p.ratingCount} /> : <span>v{p.version}</span>}
        <Link to={pluginPath(p.name)} className={cx(buttonCls("secondary", "sm"), "ml-auto h-7 px-2.5 text-xs")}>
          {t("hub.view")}
        </Link>
      </div>
    </Card>
  );
}
