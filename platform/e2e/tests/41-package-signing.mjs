import { createHash, createPublicKey, verify } from "node:crypto";
import { ADMIN_PW, BASE, api, assert, assertEq, login, newPage, shot, step, tag } from "../lib.mjs";

export default async function (t) {
  const page = await newPage(t);
  await login(page, "admin", ADMIN_PW);
  const published = await api(page, "POST", "/api/admin/connect/publish", { force: true });
  assertEq(published.status, 200, "发布接入应用");
  const { package: name, version } = published.data;
  assert(name && version, "返回已发布版本");
  const config = await api(page, "PUT", `/api/admin/plugin-policies/${encodeURIComponent(name)}`, { delivery: "auto", scope: { all: true } });
  assertEq(config.status, 200, "下发必装插件");
  const admin = (await api(page, "GET", "/api/auth/me")).data;
  const issued = await api(page, "POST", "/api/admin/tokens", {
    user_id: admin.user?.id ?? admin.id, name: `signing-${tag}`, scopes: ["hub", "registry:read"], client_kind: "dsh",
  });
  assertEq(issued.status, 201, "签发终端测试令牌");
  const headers = { Authorization: `Bearer ${issued.data.token}` };
  const readCatalog = async () => {
    const response = await fetch(`${BASE}/api/agent/catalog`, { headers });
    assertEq(response.status, 200, "读取插件目录");
    return response.json();
  };
  const catalog = await readCatalog();
  assert(catalog.required_plugins.some((plugin) => plugin.name === name && plugin.version === version), "目录钉住已上架的版本");
  const response = await fetch(`${BASE}/npm/${encodeURIComponent(name)}`, { headers });
  assertEq(response.status, 200, "读取包元数据");
  const dist = (await response.json()).versions[version].dist;
  const signature = dist["dsh-ent-signature"];
  const signer = catalog.signing_keys.find((key) => key.key_id === signature.key_id);
  const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: signer.public_key }, format: "jwk" });
  const bytes = await fetch(dist.tarball, { headers });
  assertEq(bytes.status, 200, "下载被签版本");
  const integrity = "sha512-" + createHash("sha512").update(Buffer.from(await bytes.arrayBuffer())).digest("base64");
  assertEq(integrity, dist.integrity, "下载文件匹配元数据的摘要");
  const message = Buffer.from(["dsh-ent-package-v1", name, version, integrity].join("\n"));
  assert(verify(null, message, publicKey, Buffer.from(signature.sig, "base64url")), "使用下发公钥验证实际版本");
  step("审批链的包名、版本、下载摘要和企业签名一致");

  const rotated = await api(page, "POST", "/api/admin/signing/rotate");
  assertEq(rotated.status, 200, "轮换签名密钥");
  const next = await readCatalog();
  assert(next.revision !== catalog.revision && next.signing_keys.some((key) => key.key_id === signer.key_id), "目录更新且继续信任历史版本的签名");
  await page.goto(`${BASE}/admin/registry`);
  await page.getByText("发布签名", { exact: true }).waitFor();
  await shot(page, "41-package-signing");
}
