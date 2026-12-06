import { useEffect, useState } from "react";
import { Bell, BellOff } from "lucide-react";
import { t, type MessageKey } from "../i18n.ts";
import {
  currentNotificationPermission,
  readDesktopNotificationPreference,
  requestDesktopNotificationPermission,
  resolveCurrentDesktopNotificationAvailability,
  writeDesktopNotificationPreference,
  type DesktopNotificationAvailability,
} from "../notifications/desktop.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { Icon } from "./Icon.tsx";
import { Button } from "./ui/button.tsx";
import { Popover, PopoverDescription, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover.tsx";

const STATUS_KEYS: Record<DesktopNotificationAvailability, MessageKey> = {
  ready: "notification.control.status.ready",
  off: "notification.control.status.off",
  unsupported: "notification.control.status.unsupported",
  insecure: "notification.control.status.insecure",
  denied: "notification.control.status.denied",
  default: "notification.control.status.default",
};

const HINT_KEYS: Record<DesktopNotificationAvailability, MessageKey> = {
  ready: "notification.control.hint.ready",
  off: "notification.control.hint.off",
  unsupported: "notification.control.hint.unsupported",
  insecure: "notification.control.hint.insecure",
  denied: "notification.control.hint.denied",
  default: "notification.control.hint.default",
};

export function DesktopNotificationControl() {
  const language = useUiStore((s) => s.language);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const [open, setOpen] = useState(false);
  const [availability, setAvailability] = useState<DesktopNotificationAvailability>(() =>
    resolveCurrentDesktopNotificationAvailability(),
  );

  const refresh = () => setAvailability(resolveCurrentDesktopNotificationAvailability());

  useEffect(() => {
    if (!open) return;
    refresh();
  }, [open]);

  const statusLabel = t(language, STATUS_KEYS[availability]);

  const enable = async () => {
    let permission: NotificationPermission | "unsupported";
    if (availability === "off" || currentNotificationPermission() === "granted") {
      permission = "granted";
    } else {
      // requestPermission must be invoked synchronously inside this click handler.
      permission = await requestDesktopNotificationPermission();
    }
    if (permission === "granted") {
      if (writeDesktopNotificationPreference(true)) {
        showToastKey("notification.control.enabledToast");
      } else {
        writeDesktopNotificationPreference(false);
        showToastKey("notification.control.preferenceFailedToast", undefined, true);
      }
    } else if (permission === "denied") {
      showToastKey("notification.control.permissionDeniedToast", undefined, true);
    } else if (permission === "unsupported") {
      showToastKey("notification.control.permissionUnsupportedToast", undefined, true);
    } else {
      showToastKey("notification.control.permissionDismissedToast", undefined, true);
    }
    refresh();
  };

  const disable = () => {
    if (!writeDesktopNotificationPreference(false)) {
      showToastKey("notification.control.preferenceFailedToast", undefined, true);
    } else {
      showToastKey("notification.control.disabledToast");
    }
    refresh();
  };

  const canEnable = availability === "off" || availability === "default";
  const canDisable = availability === "ready";
  const enabledPreference = readDesktopNotificationPreference();
  const icon = availability === "ready" || enabledPreference ? Bell : BellOff;

  return (
    <Popover open={open} onOpenChange={(next) => setOpen(next)}>
      <PopoverTrigger
        data-testid="desktop-notifications-btn"
        data-state={availability}
        title={statusLabel}
        aria-label={`${t(language, "notification.control.title")}: ${statusLabel}`}
        render={<Button size="icon-sm" type="button" variant="ghost" className="text-muted-foreground hover:text-foreground" />}
      >
        <Icon icon={icon} size={14} />
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-80 max-w-(--available-width)" data-testid="desktop-notifications-popup">
        <div className="flex flex-col gap-2">
          <PopoverTitle className="text-sm">{t(language, "notification.control.title")}</PopoverTitle>
          <PopoverDescription className="text-xs">{t(language, "notification.control.description")}</PopoverDescription>
          <p className="text-xs font-medium" data-testid="desktop-notifications-status">
            {statusLabel}
          </p>
          {canEnable && (
            <Button size="xs" type="button" variant="outline" onClick={() => void enable()}>
              {t(language, "notification.control.enable")}
            </Button>
          )}
          {canDisable && (
            <Button size="xs" type="button" variant="outline" onClick={disable}>
              {t(language, "notification.control.disable")}
            </Button>
          )}
          {(availability === "denied" || availability === "unsupported" || availability === "insecure") && (
            <Button size="xs" type="button" variant="outline" disabled>
              {t(language, "notification.control.enable")}
            </Button>
          )}
          <p className="text-xs text-muted-foreground">{t(language, HINT_KEYS[availability])}</p>
          {(availability === "denied" || availability === "insecure" || availability === "unsupported") && (
            <p className="text-xs text-muted-foreground">{t(language, "notification.control.browserSettings")}</p>
          )}
          <p className="text-xs text-muted-foreground">{t(language, "notification.control.hint.limits")}</p>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
