/**
 * Optional Dot entry: a sidebar action shown only for a valid saved link, and
 * a General settings row that saves or clears the browser-local URL.
 */
import {
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { Button, Input } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import {
  clearDotUrl,
  dotUrlStore,
  resolveDotUrl,
  saveDotUrl,
  watchDotUrlStorage,
} from "./dot-entry.ts";
import css from "./DotEntry.module.css";

const ExternalLinkIcon = ({ size = 16 }: { readonly size?: number }): ReactNode => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M14 4h6v6" />
    <path d="M20 4 10.5 13.5" />
    <path d="M19 14.5V19a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 19V7a1.5 1.5 0 0 1 1.5-1.5H10" />
  </svg>
);

export function DotAction({
  size,
  renderAction,
  t,
}: PropsRuntime<"sidebar.primary.action"> & PropsLocale<"codexhostImport">): ReactNode {
  const snapshot = useSyncExternalStore(dotUrlStore.subscribe, dotUrlStore.getSnapshot);
  const url = resolveDotUrl(snapshot.url);
  if (url === null) return null;
  return renderAction({
    label: t("dot.open"),
    onClick: () => {
      const current = resolveDotUrl(dotUrlStore.getSnapshot().url);
      if (current === null) return;
      window.open(current, "_blank", "noopener,noreferrer");
    },
    icon: <ExternalLinkIcon size={size} />,
  });
}

export function DotSettingsRow({
  t,
}: PropsRuntime<"settings.general.item"> & PropsLocale<"codexhostImport">): ReactNode {
  const snapshot = useSyncExternalStore(dotUrlStore.subscribe, dotUrlStore.getSnapshot);
  const inputId = useId();
  const errorId = useId();
  const [draft, setDraft] = useState(() => snapshot.url ?? "");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(snapshot.url ?? "");
    setError(null);
  }, [snapshot.url]);

  const savedUrl = resolveDotUrl(snapshot.url);
  const feedback = error ?? (snapshot.storageUnavailable ? t("dot.settings.storageError") : null);

  const handleSave = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const result = saveDotUrl(draft);
    if (result === "invalid") {
      setError(t("dot.settings.invalid"));
      return;
    }
    if (result === "storage-error") {
      setError(t("dot.settings.storageError"));
      return;
    }
    setError(null);
  };

  const handleClear = (): void => {
    const result = clearDotUrl();
    if (result === "storage-error") {
      setError(t("dot.settings.storageError"));
      return;
    }
    setError(null);
    setDraft("");
  };

  return (
    <div className={css.section} data-dot-settings>
      <div className={css.heading}>
        <div className={css.title}>{t("dot.settings.title")}</div>
        <div className={css.description}>{t("dot.settings.description")}</div>
      </div>
      <form className={css.form} onSubmit={handleSave} noValidate>
        <div className={css.field}>
          <label className={css.label} htmlFor={inputId}>
            {t("dot.settings.urlLabel")}
          </label>
          <Input
            id={inputId}
            className={css.input}
            type="url"
            inputMode="url"
            value={draft}
            placeholder={t("dot.settings.placeholder")}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={feedback !== null}
            aria-describedby={feedback !== null ? errorId : undefined}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && event.nativeEvent.isComposing) {
                event.preventDefault();
              }
            }}
          />
        </div>
        <div className={css.actions}>
          <Button type="submit" variant="primary">
            {t("dot.settings.save")}
          </Button>
          <Button type="button" variant="outline" onClick={handleClear}>
            {t("dot.settings.clear")}
          </Button>
        </div>
      </form>
      {feedback !== null ? (
        <div className={css.error} id={errorId} role="alert">
          {feedback}
        </div>
      ) : null}
      {savedUrl !== null ? (
        <a
          className={css.anchor}
          href={savedUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-dot-open-link
        >
          <ExternalLinkIcon />
          <span>{t("dot.settings.openSaved")}</span>
        </a>
      ) : null}
    </div>
  );
}

/** Contribute the sidebar action and its General settings row. */
export function registerDotEntry(ctx: ClientContext, locale: "codexhostImport"): void {
  const t = ctx.locale.bind(locale);
  ctx.effect(() => watchDotUrlStorage(), "ui-codexhost: dot URL storage");
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "codexhost.dot",
        order: 27,
        locale,
      },
      DotSettingsRow,
    ),
  );
  ctx.slots.inject("sidebar.primary.action", () =>
    ctx.slots.register(
      {
        name: "sidebar.primary.action",
        id: "codexhost-dot",
        order: 40,
        label: () => t("dot.open"),
        locale,
      },
      DotAction,
    ),
  );
}
