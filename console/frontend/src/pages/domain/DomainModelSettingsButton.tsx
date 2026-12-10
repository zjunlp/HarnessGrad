import { useContext } from "react";
import { useI18n } from "../../core/preferences";
import { OpenDomainModelSettings, type ModelSettingsDestination } from "../../shell/settingsNavigation";

export function DomainModelSettingsButton({ destination }: { destination: ModelSettingsDestination }) {
  const open = useContext(OpenDomainModelSettings);
  const { t } = useI18n();
  if (!open) return null;
  return <button type="button" className="btn btn--sm justify-self-start whitespace-nowrap" aria-haspopup="dialog"
    aria-controls="sh-set" onClick={event => open(event.currentTarget, destination)}>
    {t("Open model settings", "打开模型设置")}
  </button>;
}
