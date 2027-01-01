import { createContext, useContext, type ReactNode, type RefObject } from "react";

type RowIds = { headingId: string; descriptionId: string | undefined };

const SettingsRowContext = createContext<RowIds | null>(null);

/** One labelled row of the Settings panel: copy on the left, control on the right. */
export function SettingsRow({
  id,
  title,
  description,
  notes,
  children,
  headingRef,
}: {
  id: string;
  title: ReactNode;
  description?: ReactNode;
  notes?: ReactNode;
  children?: ReactNode;
  headingRef?: RefObject<HTMLHeadingElement | null>;
}) {
  const headingId = `${id}-heading`;
  const descriptionId = description ? `${id}-description` : undefined;
  return (
    <div className="settings-row">
      <div className="settings-row__copy">
        <h4 id={headingId} ref={headingRef} className="settings-row__title" tabIndex={-1}>
          {title}
        </h4>
        {description && (
          <p id={descriptionId} className="settings-row__description">
            {description}
          </p>
        )}
        {notes}
      </div>
      {children && (
        <div className="settings-row__control">
          <SettingsRowContext.Provider value={{ headingId, descriptionId }}>{children}</SettingsRowContext.Provider>
        </div>
      )}
    </div>
  );
}

/** A styled native checkbox switch, labelled and described by its row. */
export function SettingsSwitch({
  checked,
  disabled,
  onChange,
  label,
  describedBy,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  /** Fallback visible name only when the switch is not inside a SettingsRow. */
  label?: string;
  describedBy?: string;
}) {
  const row = useContext(SettingsRowContext);
  return (
    <label className="settings-switch">
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        aria-checked={checked}
        disabled={disabled}
        aria-labelledby={row ? row.headingId : undefined}
        aria-describedby={row ? (describedBy ?? row.descriptionId) : describedBy}
        aria-label={row ? undefined : label}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <span className="settings-switch__track" aria-hidden="true" />
    </label>
  );
}

/** A segmented choice of native radios, labelled and described by its row. */
export function SettingsSegments<T extends string>({
  name,
  value,
  options,
  onChange,
}: {
  name: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  const row = useContext(SettingsRowContext);
  return (
    <div
      className="settings-segments"
      role="radiogroup"
      aria-labelledby={row?.headingId}
      aria-describedby={row?.descriptionId}
    >
      {options.map((option) => (
        <label key={option.value} className="settings-segment">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
          />
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  );
}
