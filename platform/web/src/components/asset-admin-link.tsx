import { Link, type LinkProps } from "react-router";
import { useMenus } from "../lib/menus";

export function AssetAdminLink({
  kind,
  ...props
}: Omit<LinkProps, "to"> & { kind?: string }) {
  const { hasPage, pathOf, homePath } = useMenus();
  const pages =
    kind === "connection"
      ? ["dev-connections", "admin-plugins", "admin-review"]
      : ["admin-plugins", "admin-review"];
  const available = pages.find(hasPage);
  return (
    <Link to={available ? pathOf(available) : homePath || "/"} {...props} />
  );
}
