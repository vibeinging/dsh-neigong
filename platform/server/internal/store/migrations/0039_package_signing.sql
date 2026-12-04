-- 发布签名：企业托管的包版本上架时签名，Agent 端安装企业插件之前用企业下发的公钥验签。
--
-- 签名覆盖「包名、版本号、tarball 的 integrity」，随 packument 的 dist.dsh-ent-signature 下发。
-- 私钥用主密钥封存在 settings 里（package_signing_keys），这里只存签名结果。
-- 从上游镜像来的公共包（含离线包导入的）不签；这个功能上线前就已上架的托管版本由启动时的补签补上。
ALTER TABLE npm_versions
  ADD COLUMN signature   TEXT        NOT NULL DEFAULT '',
  ADD COLUMN sign_key_id TEXT        NOT NULL DEFAULT '',
  ADD COLUMN signed_at   TIMESTAMPTZ NULL;
