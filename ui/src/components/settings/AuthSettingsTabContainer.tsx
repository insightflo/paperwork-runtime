import type { UsageLimitGateGeneralSettings } from "@/api/instanceSettings";
import { EmailAuthSettingsPanel } from "./EmailAuthSettingsPanel";
import { SocialAuthSettingsPanel } from "./SocialAuthSettingsPanel";

export interface AuthSettingsTabContainerProps {
  settings?: UsageLimitGateGeneralSettings | null;
  onSaved?: () => void;
  origin?: string;
}

export function AuthSettingsTabContainer({ settings, onSaved, origin }: AuthSettingsTabContainerProps) {
  return (
    <div role="tabpanel" id="panel-auth" aria-labelledby="tab-auth" tabIndex={0} className="space-y-6">
      <EmailAuthSettingsPanel settings={settings} onSaved={onSaved} />
      <SocialAuthSettingsPanel settings={settings} onSaved={onSaved} origin={origin} embedded />
    </div>
  );
}
