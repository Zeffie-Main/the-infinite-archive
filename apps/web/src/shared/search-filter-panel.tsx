import type { ReactNode } from "react";
import "./search-filter-panel.css";

/** Shared shell for the Cards and Collection search filter panels. */
export function SearchFilterPanel({
  titleId,
  title,
  className,
  children,
  beforeFooter,
  footer,
}: {
  titleId: string;
  title: string;
  className?: string;
  children: ReactNode;
  beforeFooter?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <section
      className={`filter-panel search-filter-panel${className ? ` ${className}` : ""}`}
      aria-labelledby={titleId}
    >
      <header className="search-filter-panel__header">
        <h2 id={titleId}>{title}</h2>
      </header>
      <div className="search-filter-panel__body">{children}</div>
      {beforeFooter}
      {footer && <footer className="search-filter-panel__footer">{footer}</footer>}
    </section>
  );
}

/** One label-left, control-right filter row with a thin divider below. */
export function SearchFilterRow({
  label,
  htmlFor,
  className,
  message,
  children,
}: {
  label: string;
  htmlFor?: string;
  className?: string;
  message?: string;
  children: ReactNode;
}) {
  return (
    <div className={`search-filter-row${className ? ` ${className}` : ""}`}>
      {htmlFor ? (
        <label className="search-filter-row__label" htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <span className="search-filter-row__label">{label}</span>
      )}
      <div className="search-filter-row__control">{children}</div>
      {message && (
        <p className="search-filter-row__message" role="status">
          {message}
        </p>
      )}
    </div>
  );
}

/** Pill toggle group for filter panel options. */
export function SearchFilterPills({
  label,
  className,
  children,
}: {
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`search-filter-pills${className ? ` ${className}` : ""}`} role="group" aria-label={label}>
      {children}
    </div>
  );
}
