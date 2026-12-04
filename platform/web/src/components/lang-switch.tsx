import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import { LANGUAGES, ensureLanguage } from "../i18n";
import { inputCls } from "./ui";

/** 语言切换：选择会记在 localStorage，下次打开沿用。切到英文时按需补加载 en 包。 */
export function LangSwitch({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <label className={className}>
      <span className="sr-only">{t("shell.language")}</span>
      <select
        className={inputCls}
        value={i18n.language}
        onChange={(e) => {
          const v = e.target.value;
          // 中文是内置包，直接同步切换（选完立即刷新页面也不能丢）；英文才需要按需补包
          if (v.startsWith("en")) void ensureLanguage(v).then(() => i18n.changeLanguage(v));
          else void i18n.changeLanguage(v);
        }}
      >
        {LANGUAGES.map((l) => (
          <option key={l.code} value={l.code}>
            {l.label}
          </option>
        ))}
      </select>
    </label>
  );
}
